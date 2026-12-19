// Woodley Web Services admin. Plain JS, no build step.
// Sign-in uses Netlify Identity's API at /.netlify/identity (invite-only).
// All data comes from /api/admin/*, which re-checks the login and an email
// allow-list on the server for every request.
(function () {
  "use strict";

  var app = document.getElementById("app");
  var ID = "/.netlify/identity";
  var STORE = "wws_admin_session";

  // ------------------------------------------------------------ helpers
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
        else if (k === "value") el.value = v;
        else el.setAttribute(k, v === true ? "" : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === undefined || c === null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  function render() { app.textContent = ""; for (var i = 0; i < arguments.length; i++) add(app, arguments[i]); }

  function money(c) {
    var n = (Number(c) || 0) / 100;
    return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
  }
  function toCents(text) {
    var s = String(text || "").replace(/[$,\s]/g, "");
    if (s === "") return 0;
    var n = Number(s);
    if (!isFinite(n)) return NaN;
    return Math.round(n * 100);
  }
  function centsInput(c) { return c ? (c / 100).toFixed(2) : ""; }
  function fmtDate(iso) {
    if (!iso) return "";
    var d = new Date(iso.length === 10 ? iso + "T12:00:00" : iso);
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }
  function todayIso() { var d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
  function badge(s) { return h("span", { class: "badge " + s, text: s }); }
  var toastTimer;
  function toast(msg, isBad) {
    var t = document.getElementById("toast");
    t.textContent = msg; t.className = "toast" + (isBad ? " bad" : ""); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function field(label, input) { return h("label", null, label, input); }
  function formData(form) {
    var out = {};
    Array.prototype.forEach.call(form.elements, function (el) { if (el.name) out[el.name] = el.value; });
    return out;
  }

  // ------------------------------------------------------------ session
  function getSession() { try { return JSON.parse(localStorage.getItem(STORE) || "null"); } catch (e) { return null; } }
  function setSession(tok) {
    if (!tok) { try { localStorage.removeItem(STORE); } catch (e) {} return; }
    var s = { access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
    try { localStorage.setItem(STORE, JSON.stringify(s)); } catch (e) {}
  }

  function idFetch(path, opts) {
    return fetch(ID + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error_description || data.msg || data.error || "Sign-in failed");
        return data;
      });
    });
  }
  function tokenRequest(params) {
    return idFetch("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString()
    });
  }
  var refreshing = null;
  function freshToken() {
    var s = getSession();
    if (!s) return Promise.resolve(null);
    if (s.expires_at - Date.now() > 60000) return Promise.resolve(s.access_token);
    if (!refreshing) {
      refreshing = tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh_token })
        .then(function (tok) { setSession(tok); return tok.access_token; })
        .catch(function () { setSession(null); return null; })
        .then(function (t) { refreshing = null; return t; });
    }
    return refreshing;
  }

  function api(method, path, body) {
    return freshToken().then(function (token) {
      if (!token) { showLogin(); throw new Error("Please sign in"); }
      return fetch("/api/admin" + path, {
        method: method,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (r.status === 401) { setSession(null); showLogin("Your session ended, or this email isn't on the admin list."); throw new Error("unauthorized"); }
        if (!r.ok) throw new Error(data.error || "Request failed (" + r.status + ")");
        return data;
      });
    });
  }
  function fail(e) { if (e && e.message !== "unauthorized" && e.message !== "Please sign in") toast(e.message, true); }

  // ------------------------------------------------------------ auth screens
  function chrome(signedIn) {
    document.getElementById("tabs").hidden = !signedIn;
    document.getElementById("signout").hidden = !signedIn;
  }

  function showLogin(note) {
    chrome(false);
    var err = h("p", { class: "err", role: "alert" });
    var form = h("form", { class: "card", onsubmit: function (e) {
      e.preventDefault();
      var d = formData(form); err.textContent = "";
      tokenRequest({ grant_type: "password", username: d.email, password: d.password })
        .then(function (tok) { setSession(tok); location.hash = "#/"; route(); })
        .catch(function (e2) { err.textContent = e2.message; });
    } },
      h("h1", { text: "Sign in" }),
      note ? h("p", { class: "muted", text: note }) : null,
      field("Email", h("input", { name: "email", type: "email", autocomplete: "username", required: true })),
      field("Password", h("input", { name: "password", type: "password", autocomplete: "current-password", required: true })),
      err,
      h("div", { class: "row spread" },
        h("button", { type: "submit", text: "Sign in" }),
        h("button", { type: "button", class: "link", text: "Forgot password?", onclick: showForgot }))
    );
    render(h("div", { class: "auth" }, form,
      h("p", { class: "muted", text: "Invite only. Ask an admin to invite your email in Netlify Identity." })));
  }

  function showForgot() {
    var msg = h("p", { class: "muted" });
    var form = h("form", { class: "card", onsubmit: function (e) {
      e.preventDefault();
      idFetch("/recover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: formData(form).email }) })
        .then(function () { msg.textContent = "If that email has an account, a reset link is on its way."; })
        .catch(function () { msg.textContent = "If that email has an account, a reset link is on its way."; });
    } },
      h("h1", { text: "Reset password" }),
      field("Email", h("input", { name: "email", type: "email", required: true })),
      msg,
      h("div", { class: "row spread" }, h("button", { type: "submit", text: "Send reset link" }),
        h("button", { type: "button", class: "link", text: "Back to sign in", onclick: function () { showLogin(); } })));
    render(h("div", { class: "auth" }, form));
  }

  function showSetPassword(title, onSubmit) {
    var err = h("p", { class: "err", role: "alert" });
    var form = h("form", { class: "card", onsubmit: function (e) {
      e.preventDefault();
      var d = formData(form); err.textContent = "";
      if (d.password.length < 12) { err.textContent = "Use at least 12 characters."; return; }
      if (d.password !== d.confirm) { err.textContent = "The passwords don't match."; return; }
      onSubmit(d.password).then(function () {
        history.replaceState(null, "", "/admin/#/"); route();
      }).catch(function (e2) { err.textContent = e2.message; });
    } },
      h("h1", { text: title }),
      field("New password (12+ characters)", h("input", { name: "password", type: "password", autocomplete: "new-password", required: true })),
      field("Confirm password", h("input", { name: "confirm", type: "password", autocomplete: "new-password", required: true })),
      err, h("button", { type: "submit", text: "Save password" }));
    render(h("div", { class: "auth" }, form));
  }

  // Handles links from Identity emails: #invite_token=…, #recovery_token=…
  function handleAuthHash() {
    var p = new URLSearchParams(location.hash.replace(/^#\/?/, ""));
    var invite = p.get("invite_token"), recovery = p.get("recovery_token"), confirm = p.get("confirmation_token");
    if (invite) {
      chrome(false);
      showSetPassword("Set your password", function (pw) {
        return idFetch("/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "signup", token: invite, password: pw }) })
          .then(setSession);
      });
      return true;
    }
    if (recovery) {
      chrome(false);
      idFetch("/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "recovery", token: recovery }) })
        .then(function (tok) {
          setSession(tok);
          showSetPassword("Choose a new password", function (pw) {
            return idFetch("/user", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok.access_token }, body: JSON.stringify({ password: pw }) });
          });
        })
        .catch(function (e) { showLogin("That reset link didn't work (" + e.message + "). Request a new one."); });
      return true;
    }
    if (confirm) {
      idFetch("/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "signup", token: confirm }) })
        .then(function (tok) { setSession(tok); history.replaceState(null, "", "/admin/#/"); route(); })
        .catch(function (e) { showLogin(e.message); });
      return true;
    }
    return false;
  }

  document.getElementById("signout").addEventListener("click", function () {
    var s = getSession();
    if (s) fetch(ID + "/logout", { method: "POST", headers: { Authorization: "Bearer " + s.access_token } }).catch(function () {});
    setSession(null); showLogin("Signed out.");
  });

  // ------------------------------------------------------------ views
  function dashboard() {
    return api("GET", "/dashboard").then(function (d) {
      render(
        h("h1", { text: "Overview" }),
        h("div", { class: "stats" },
          stat("New leads", d.new_inquiries, "#/inquiries?status=new"),
          stat("Outstanding", money(d.outstanding_cents), "#/invoices?status=sent"),
          stat("Overdue", money(d.overdue_cents), "#/invoices?status=sent", d.overdue_cents > 0),
          stat("Paid this month", money(d.paid_this_month_cents), "#/invoices?status=paid")),
        h("div", { class: "row" },
          h("a", { class: "btn", href: "#/invoices/new", text: "New invoice" }),
          h("a", { class: "btn ghost", href: "#/clients/new", text: "New client" }))
      );
    });
  }
  function stat(label, value, href, warn) {
    return h("a", { class: "stat nodeco" + (warn ? " warn" : ""), href: href }, h("span", { class: "muted", text: label }), h("b", { text: String(value) }));
  }

  function pills(base, current, options) {
    return h("div", { class: "pills" }, options.map(function (o) {
      return h("a", { href: base + (o ? "?status=" + o : ""), class: (current || "") === o ? "on" : "", text: o || "all" });
    }));
  }

  // ---- leads
  function inquiries(q) {
    return api("GET", "/inquiries" + (q.status ? "?status=" + encodeURIComponent(q.status) : "")).then(function (rows) {
      render(
        h("h1", { text: "Leads" }),
        pills("#/inquiries", q.status, ["", "new", "contacted", "won", "closed"]),
        rows.length ? h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Received" }), h("th", { text: "Name / business" }), h("th", { text: "Form" }), h("th", { text: "Need" }), h("th", { text: "Status" }))),
          h("tbody", null, rows.map(function (r) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/inquiries/" + r.id; } },
              h("td", { text: fmtDate(r.submitted_at) }),
              h("td", null, h("div", { text: r.name || r.email }), h("div", { class: "muted", text: r.business || "" })),
              h("td", { text: r.form_name === "client-onboarding" ? "Onboarding" : "Inquiry" }),
              h("td", { text: r.need || "" }),
              h("td", null, badge(r.status)));
          })))) : h("p", { class: "muted", text: "No leads here yet." })
      );
      cacheLeads = rows;
    });
  }
  var cacheLeads = [];

  function inquiry(id) {
    var found = cacheLeads.filter(function (r) { return r.id === id; })[0];
    var load = found ? Promise.resolve(found) : api("GET", "/inquiries").then(function (rows) { cacheLeads = rows; return rows.filter(function (r) { return r.id === id; })[0]; });
    return load.then(function (r) {
      if (!r) { render(h("p", { text: "Lead not found." })); return; }
      var status = h("select", { name: "status" }, ["new", "contacted", "won", "closed"].map(function (s) { return h("option", { value: s, text: s, selected: s === r.status }); }));
      var notes = h("textarea", { name: "admin_notes", value: r.admin_notes || "" });
      var data = r.data || {};
      render(
        h("p", null, h("a", { href: "#/inquiries", text: "← Leads" })),
        h("h1", { text: r.business || r.name || r.email }),
        h("div", { class: "card" },
          h("dl", { class: "kv" },
            h("dt", { text: "Received" }), h("dd", { text: new Date(r.submitted_at).toLocaleString() }),
            h("dt", { text: "Form" }), h("dd", { text: r.form_name }),
            Object.keys(data).map(function (k) { return [h("dt", { text: k.replace(/_/g, " ") }), h("dd", { text: String(data[k]) })]; }))),
        h("div", { class: "card" },
          h("div", { class: "grid2" }, field("Status", status), h("div")),
          field("Internal notes", notes),
          h("div", { class: "row" },
            h("button", { type: "button", text: "Save", onclick: function () {
              api("PATCH", "/inquiries/" + r.id, { status: status.value, admin_notes: notes.value })
                .then(function (u) { Object.assign(r, u); toast("Saved"); }).catch(fail);
            } }),
            r.client_id
              ? h("a", { class: "btn ghost", href: "#/clients/" + r.client_id, text: "Open client" })
              : h("button", { type: "button", class: "ghost", text: "Make client", onclick: function () {
                  api("POST", "/inquiries/" + r.id + "/convert").then(function (res) {
                    cacheLeads = []; toast("Client created"); location.hash = "#/clients/" + res.client_id;
                  }).catch(fail);
                } }),
            h("a", { class: "btn ghost", href: "mailto:" + encodeURIComponent(r.email), text: "Email" })))
      );
    });
  }

  // ---- clients
  function clients() {
    return api("GET", "/clients").then(function (rows) {
      render(
        h("div", { class: "row spread" }, h("h1", { text: "Clients" }), h("a", { class: "btn", href: "#/clients/new", text: "New client" })),
        rows.length ? h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Name" }), h("th", { text: "Business" }), h("th", { text: "Email" }), h("th", { text: "Phone" }))),
          h("tbody", null, rows.map(function (c) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/clients/" + c.id; } },
              h("td", { text: c.name }), h("td", { text: c.business || "" }), h("td", { text: c.email || "" }), h("td", { text: c.phone || "" }));
          })))) : h("p", { class: "muted", text: "No clients yet. Turn a lead into a client, or add one." })
      );
    });
  }

  function clientForm(c, onSaved) {
    c = c || {};
    var err = h("p", { class: "err" });
    var form = h("form", { class: "card", onsubmit: function (e) {
      e.preventDefault(); err.textContent = "";
      var d = formData(form);
      (c.id ? api("PATCH", "/clients/" + c.id, d) : api("POST", "/clients", d))
        .then(function (saved) { toast("Saved"); onSaved(saved); })
        .catch(function (e2) { err.textContent = e2.message; });
    } },
      h("div", { class: "grid2" },
        field("Contact name *", h("input", { name: "name", required: true, value: c.name || "" })),
        field("Business", h("input", { name: "business", value: c.business || "" })),
        field("Email", h("input", { name: "email", type: "email", value: c.email || "" })),
        field("Phone", h("input", { name: "phone", type: "tel", value: c.phone || "" }))),
      field("Billing address", h("textarea", { name: "billing_address", value: c.billing_address || "" })),
      field("Notes", h("textarea", { name: "notes", value: c.notes || "" })),
      err, h("button", { type: "submit", text: c.id ? "Save client" : "Create client" }));
    return form;
  }

  function client(id) {
    if (id === "new") {
      render(h("p", null, h("a", { href: "#/clients", text: "← Clients" })), h("h1", { text: "New client" }),
        clientForm(null, function (saved) { location.hash = "#/clients/" + saved.id; }));
      return Promise.resolve();
    }
    return api("GET", "/clients/" + id).then(function (c) {
      var domain = h("input", { name: "domain", placeholder: "clientbusiness.com" });
      render(
        h("p", null, h("a", { href: "#/clients", text: "← Clients" })),
        h("div", { class: "row spread" }, h("h1", { text: c.business || c.name }),
          h("a", { class: "btn", href: "#/invoices/new?client=" + c.id, text: "New invoice" })),
        clientForm(c, function () { route(); }),
        h("h2", { text: "Websites" }),
        h("div", { class: "card" },
          c.sites.length ? h("ul", null, c.sites.map(function (s) { return h("li", null, s.domain + " ", badge(s.status)); })) : h("p", { class: "muted", text: "No websites yet." }),
          h("div", { class: "row" }, h("div", { class: "grow" }, domain),
            h("button", { type: "button", class: "ghost", text: "Add website", onclick: function () {
              api("POST", "/sites", { client_id: c.id, domain: domain.value, status: "building" }).then(function () { toast("Website added"); route(); }).catch(fail);
            } }))),
        h("h2", { text: "Invoices" }),
        invoiceTable(c.invoices, false)
      );
    });
  }

  // ---- invoices
  function invoiceTable(rows, showClient) {
    if (!rows.length) return h("p", { class: "muted", text: "No invoices yet." });
    return h("div", { class: "tablewrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Number" }), showClient ? h("th", { text: "Client" }) : null, h("th", { text: "Issued" }), h("th", { text: "Due" }), h("th", { class: "num", text: "Total" }), h("th", { class: "num", text: "Balance" }), h("th", { text: "Status" }))),
      h("tbody", null, rows.map(function (i) {
        return h("tr", { class: "click", onclick: function () { location.hash = "#/invoices/" + i.id; } },
          h("td", { text: i.number }),
          showClient ? h("td", { text: (i.clients && (i.clients.business || i.clients.name)) || "" }) : null,
          h("td", { text: fmtDate(i.issue_date) }), h("td", { text: fmtDate(i.due_date) }),
          h("td", { class: "num", text: money(i.total_cents) }), h("td", { class: "num", text: money(i.balance_cents) }),
          h("td", null, badge(i.display_status)));
      }))));
  }

  function invoices(q) {
    return api("GET", "/invoices" + (q.status ? "?status=" + encodeURIComponent(q.status) : "")).then(function (rows) {
      render(
        h("div", { class: "row spread" }, h("h1", { text: "Invoices" }), h("a", { class: "btn", href: "#/invoices/new", text: "New invoice" })),
        pills("#/invoices", q.status, ["", "draft", "sent", "paid", "void"]),
        invoiceTable(rows, true));
    });
  }

  function invoiceEditor(existing, q) {
    return Promise.all([api("GET", "/clients"), api("GET", "/services"), api("GET", "/issuer")]).then(function (res) {
      var clientsList = res[0], services = res[1].filter(function (s) { return s.active; }), issuer = res[2];
      var inv = existing || {};
      var err = h("p", { class: "err", role: "alert" });
      var clientSel = h("select", { name: "client_id", required: true },
        h("option", { value: "", text: "Choose a client" }),
        clientsList.map(function (c) { return h("option", { value: c.id, text: (c.business ? c.business + " (" + c.name + ")" : c.name), selected: c.id === (inv.client_id || q.client) }); }));
      var issue = h("input", { type: "date", name: "issue_date", value: inv.issue_date || todayIso() });
      var due = h("input", { type: "date", name: "due_date", value: inv.due_date || "" , placeholder: "" });
      var discount = h("input", { inputmode: "decimal", name: "discount", value: centsInput(inv.discount_cents), placeholder: "0.00" });
      var notes = h("textarea", { name: "notes", value: inv.notes || "", placeholder: "Shown on the invoice" });
      var itemsBox = h("div", { class: "items" });
      var totalsBox = h("div", { class: "totals" });

      function addRow(it) {
        it = it || {};
        var svc = h("select", { "aria-label": "Fill from service", onchange: function () {
          var s = services.filter(function (x) { return x.id === svc.value; })[0];
          if (s) { desc.value = s.name + (s.description ? ": " + s.description : ""); price.value = centsInput(s.default_price_cents); recalc(); }
          svc.value = "";
        } }, h("option", { value: "", text: services.length ? "+ From service list" : "No saved services" }), services.map(function (s) { return h("option", { value: s.id, text: s.name + " · " + money(s.default_price_cents) }); }));
        var desc = h("input", { placeholder: "Description", value: it.description || "", "aria-label": "Description" });
        var qty = h("input", { inputmode: "decimal", value: it.quantity != null ? String(it.quantity) : "1", "aria-label": "Quantity" });
        var price = h("input", { inputmode: "decimal", placeholder: "0.00", value: centsInput(it.unit_price_cents), "aria-label": "Unit price" });
        var total = h("div", { class: "total" });
        var row = h("div", { class: "item" },
          h("div", { class: "desc" }, services.length ? svc : null, desc),
          h("label", { class: "m0" }, "Qty", qty),
          h("label", { class: "m0" }, "Price ($)", price),
          total,
          h("button", { type: "button", class: "ghost", "aria-label": "Remove line", text: "×", onclick: function () { row.remove(); recalc(); } }));
        row._read = function () { return { description: desc.value.trim(), quantity: Number(qty.value), unit_price_cents: toCents(price.value) }; };
        row._total = total;
        [desc, qty, price].forEach(function (x) { x.addEventListener("input", recalc); });
        itemsBox.appendChild(row);
        recalc();
      }
      function readItems() { return Array.prototype.map.call(itemsBox.children, function (r) { return r._read(); }); }
      function recalc() {
        var sub = 0;
        Array.prototype.forEach.call(itemsBox.children, function (r) {
          var it = r._read(); var t = isFinite(it.unit_price_cents) && it.quantity > 0 ? Math.round(it.quantity * it.unit_price_cents) : 0;
          r._total.textContent = money(t); sub += t;
        });
        var disc = toCents(discount.value) || 0;
        totalsBox.textContent = "";
        add(totalsBox, [
          h("div", null, h("span", { text: "Subtotal" }), h("span", { text: money(sub) })),
          disc ? h("div", null, h("span", { text: "Discount" }), h("span", { text: "−" + money(disc) })) : null,
          h("div", { class: "grand" }, h("span", { text: "Total" }), h("span", { text: money(sub - disc) }))]);
      }
      discount.addEventListener("input", recalc);
      (inv.items && inv.items.length ? inv.items : [null]).forEach(addRow);

      function save() {
        err.textContent = "";
        var items = readItems().filter(function (it) { return it.description || it.unit_price_cents; });
        if (!clientSel.value) { err.textContent = "Choose a client."; return; }
        if (!items.length) { err.textContent = "Add at least one line item."; return; }
        for (var i = 0; i < items.length; i++) {
          if (!items[i].description) { err.textContent = "Line " + (i + 1) + " needs a description."; return; }
          if (!isFinite(items[i].unit_price_cents) || items[i].unit_price_cents < 0) { err.textContent = "Line " + (i + 1) + " has an invalid price."; return; }
          if (!(items[i].quantity > 0)) { err.textContent = "Line " + (i + 1) + " needs a quantity above 0."; return; }
        }
        var disc = toCents(discount.value);
        if (!isFinite(disc) || disc < 0) { err.textContent = "Discount must be a positive amount."; return; }
        var payload = { client_id: clientSel.value, issue_date: issue.value, notes: notes.value, discount_cents: disc, items: items };
        if (due.value) payload.due_date = due.value;
        var call = inv.id ? api("PATCH", "/invoices/" + inv.id, payload) : api("POST", "/invoices", payload);
        call.then(function (saved) { toast("Draft saved"); location.hash = "#/invoices/" + saved.id; })
          .catch(function (e) { err.textContent = e.message; });
      }

      render(
        h("p", null, h("a", { href: inv.id ? "#/invoices/" + inv.id : "#/invoices", text: "← Back" })),
        h("h1", { text: inv.id ? "Edit " + inv.number : "New invoice" }),
        h("p", { class: "muted", text: "From " + issuer.name + (inv.id ? "" : ". The number is assigned when you save.") }),
        h("div", { class: "card" },
          h("div", { class: "grid3" }, field("Client", clientSel), field("Issue date", issue), field("Due date (blank = " + issuer.default_terms_days + " days)", due)),
          clientsList.length ? null : h("p", { class: "muted" }, "No clients yet. ", h("a", { href: "#/clients/new", text: "Add one first." }))),
        h("div", { class: "card" }, h("h2", { text: "Line items", class: "mt0" }), itemsBox,
          h("button", { type: "button", class: "ghost", text: "+ Add line", onclick: function () { addRow(); } })),
        h("div", { class: "card" }, h("div", { class: "grid2" }, h("div", null, field("Discount ($)", discount), field("Notes", notes)), totalsBox)),
        err,
        h("div", { class: "row" }, h("button", { type: "button", text: "Save draft", onclick: save }), h("a", { class: "btn ghost", href: "#/invoices", text: "Cancel" }))
      );
    });
  }

  function invoice(id, q) {
    if (id === "new") return invoiceEditor(null, q);
    return api("GET", "/invoices/" + id).then(function (inv) {
      if (q.edit && inv.status === "draft") return invoiceEditor(inv, q);
      var link = location.origin + "/invoice/?t=" + inv.public_token;
      var actions = [];
      if (inv.status === "draft") {
        actions.push(h("a", { class: "btn ghost", href: "#/invoices/" + inv.id + "?edit=1", text: "Edit" }));
        actions.push(h("button", { type: "button", text: "Mark as sent", onclick: function () {
          if (!confirm("Mark " + inv.number + " as sent? It can't be edited after this; you'd void it and make a new one.")) return;
          api("POST", "/invoices/" + inv.id + "/send").then(function () { toast("Marked as sent. Copy the link to send it."); route(); }).catch(fail);
        } }));
      }
      if (inv.status !== "draft" && inv.status !== "void") {
        actions.push(h("button", { type: "button", text: "Copy client link", onclick: function () {
          (navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject()).then(function () { toast("Link copied"); }, function () { prompt("Copy this link:", link); });
        } }));
      }
      if (inv.status !== "draft") {
        actions.push(h("a", { class: "btn ghost", href: "/invoice/?t=" + encodeURIComponent(inv.public_token), target: "_blank", rel: "noopener", text: "View / print" }));
      }
      if (inv.status !== "void" && inv.paid_cents === 0) {
        actions.push(h("button", { type: "button", class: "danger", text: "Void", onclick: function () {
          var reason = prompt("Void " + inv.number + "? This can't be undone. Reason (optional):");
          if (reason === null) return;
          api("POST", "/invoices/" + inv.id + "/void", { reason: reason }).then(function () { toast("Voided"); route(); }).catch(fail);
        } }));
      }

      var payForm = null;
      if (inv.status === "sent") {
        var amt = h("input", { inputmode: "decimal", value: centsInput(inv.balance_cents) });
        var method = h("select", null, h("option", { value: "zelle", text: "Zelle" }), h("option", { value: "other", text: "Other" }));
        var ref = h("input", { placeholder: "Zelle confirmation #" });
        var paidOn = h("input", { type: "date", value: todayIso() });
        payForm = h("div", { class: "card" }, h("h2", { text: "Record a payment", class: "mt0" }),
          h("p", { class: "muted", text: "Stripe payments record themselves. Use this for Zelle." }),
          h("div", { class: "grid2" }, field("Amount ($)", amt), field("Method", method), field("Reference", ref), field("Date received", paidOn)),
          h("button", { type: "button", text: "Record payment", onclick: function () {
            var c = toCents(amt.value);
            if (!(c > 0)) { toast("Enter an amount", true); return; }
            api("POST", "/invoices/" + inv.id + "/payments", { amount_cents: c, method: method.value, reference: ref.value, paid_on: paidOn.value })
              .then(function () { toast("Payment recorded"); route(); }).catch(fail);
          } }));
      }

      render(
        h("p", null, h("a", { href: "#/invoices", text: "← Invoices" })),
        h("div", { class: "row spread" }, h("h1", null, inv.number + " ", badge(inv.display_status))),
        h("div", { class: "row mb" }, actions),
        h("div", { class: "card" },
          h("dl", { class: "kv" },
            h("dt", { text: "Client" }), h("dd", null, inv.client ? h("a", { href: "#/clients/" + inv.client.id, text: inv.client.business || inv.client.name }) : ""),
            h("dt", { text: "Issued" }), h("dd", { text: fmtDate(inv.issue_date) }),
            h("dt", { text: "Due" }), h("dd", { text: fmtDate(inv.due_date) }),
            inv.sent_at ? [h("dt", { text: "Marked sent" }), h("dd", { text: new Date(inv.sent_at).toLocaleString() })] : null,
            inv.notes ? [h("dt", { text: "Notes" }), h("dd", { text: inv.notes })] : null)),
        h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Description" }), h("th", { class: "num", text: "Qty" }), h("th", { class: "num", text: "Price" }), h("th", { class: "num", text: "Amount" }))),
          h("tbody", null, inv.items.map(function (it) {
            return h("tr", null, h("td", { text: it.description }), h("td", { class: "num", text: String(Number(it.quantity)) }), h("td", { class: "num", text: money(it.unit_price_cents) }), h("td", { class: "num", text: money(it.line_total_cents) }));
          })))),
        h("div", { class: "card totals mt" },
          h("div", null, h("span", { text: "Subtotal" }), h("span", { text: money(inv.subtotal_cents) })),
          inv.discount_cents ? h("div", null, h("span", { text: "Discount" }), h("span", { text: "−" + money(inv.discount_cents) })) : null,
          h("div", { class: "grand" }, h("span", { text: "Total" }), h("span", { text: money(inv.total_cents) })),
          h("div", null, h("span", { text: "Paid" }), h("span", { text: money(inv.paid_cents) })),
          h("div", null, h("b", { text: "Balance due" }), h("b", { text: money(inv.balance_cents) }))),
        payForm,
        inv.payments.length ? [h("h2", { text: "Payments" }), h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Date" }), h("th", { text: "Method" }), h("th", { text: "Reference" }), h("th", { class: "num", text: "Amount" }), h("th"))),
          h("tbody", null, inv.payments.map(function (p) {
            return h("tr", null, h("td", { text: fmtDate(p.paid_on) }), h("td", { text: p.method }), h("td", { text: p.reference || "" }), h("td", { class: "num", text: money(p.amount_cents) }),
              h("td", null, p.method !== "stripe" ? h("button", { type: "button", class: "link", text: "Remove", onclick: function () {
                if (!confirm("Remove this " + money(p.amount_cents) + " payment record?")) return;
                api("DELETE", "/payments/" + p.id).then(function () { toast("Removed"); route(); }).catch(fail);
              } }) : null));
          }))))] : null
      );
    });
  }

  // ---- services
  function servicesView() {
    return api("GET", "/services").then(function (rows) {
      var err = h("p", { class: "err" });
      var form = h("form", { class: "card", onsubmit: function (e) {
        e.preventDefault(); err.textContent = "";
        var d = formData(form); var c = toCents(d.price);
        if (!isFinite(c) || c < 0) { err.textContent = "Enter a valid price."; return; }
        api("POST", "/services", { name: d.name, description: d.description, default_price_cents: c })
          .then(function () { toast("Service added"); route(); }).catch(function (e2) { err.textContent = e2.message; });
      } },
        h("h2", { text: "Add a service", class: "mt0" }),
        h("div", { class: "grid3" }, field("Name", h("input", { name: "name", required: true })), field("Default price ($)", h("input", { name: "price", inputmode: "decimal", required: true })), field("Description", h("input", { name: "description" }))),
        err, h("button", { type: "submit", text: "Add service" }));
      render(
        h("h1", { text: "Services" }),
        h("p", { class: "muted", text: "Saved line items you can drop into invoices. Prices can still be changed on each invoice." }),
        form,
        rows.length ? h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Service" }), h("th", { class: "num", text: "Default price" }), h("th", { text: "Status" }), h("th"))),
          h("tbody", null, rows.map(function (s) {
            return h("tr", null, h("td", null, h("div", { text: s.name }), h("div", { class: "muted", text: s.description || "" })),
              h("td", { class: "num", text: money(s.default_price_cents) }),
              h("td", null, badge(s.active ? "active" : "hidden")),
              h("td", null, h("button", { type: "button", class: "link", text: s.active ? "Hide" : "Show", onclick: function () {
                api("PATCH", "/services/" + s.id, { active: !s.active }).then(function () { route(); }).catch(fail);
              } })));
          })))) : h("p", { class: "muted", text: "No saved services yet." })
      );
    });
  }

  // ---- settings
  function settings() {
    return Promise.all([api("GET", "/issuer"), api("GET", "/me")]).then(function (res) {
      var iss = res[0], me = res[1];
      var err = h("p", { class: "err" });
      var form = h("form", { class: "card", onsubmit: function (e) {
        e.preventDefault(); err.textContent = "";
        var d = formData(form); d.default_terms_days = Number(d.default_terms_days);
        api("PATCH", "/issuer", d).then(function () { toast("Saved"); }).catch(function (e2) { err.textContent = e2.message; });
      } },
        h("p", { class: "muted", text: "Invoices are issued by " + iss.name + " and numbered " + iss.invoice_prefix + "-YEAR-0001." }),
        h("div", { class: "grid2" },
          field("Billing email on invoices", h("input", { name: "email", type: "email", value: iss.email || "" })),
          field("Phone on invoices", h("input", { name: "phone", value: iss.phone || "" }))),
        field("Business address", h("textarea", { name: "address", value: iss.address || "" })),
        h("div", { class: "grid2" },
          field("Zelle email or phone (never a bank account number)", h("input", { name: "zelle_contact", value: iss.zelle_contact || "" })),
          field("Default payment terms (days)", h("input", { name: "default_terms_days", type: "number", min: "0", max: "120", value: String(iss.default_terms_days) }))),
        field("Payment note shown on invoices", h("textarea", { name: "payment_note", value: iss.payment_note || "", placeholder: "e.g. Please include the invoice number in the Zelle memo." })),
        err, h("button", { type: "submit", text: "Save settings" }));
      render(h("h1", { text: "Settings" }), form, h("p", { class: "muted", text: "Signed in as " + me.email + "." }));
    });
  }

  // ------------------------------------------------------------ router
  function parseHash() {
    var raw = location.hash.replace(/^#/, "") || "/";
    var parts = raw.split("?");
    return { path: parts[0], query: Object.fromEntries(new URLSearchParams(parts[1] || "")) };
  }

  function route() {
    if (handleAuthHash()) return;
    if (!getSession()) { showLogin(); return; }
    chrome(true);
    var r = parseHash(), m, p = r.path;
    Array.prototype.forEach.call(document.querySelectorAll("#tabs a"), function (a) {
      var target = a.getAttribute("href").slice(1);
      a.className = (target === "/" ? p === "/" : p.indexOf(target) === 0) ? "on" : "";
    });
    var job;
    if (p === "/") job = dashboard();
    else if (p === "/inquiries") job = inquiries(r.query);
    else if ((m = p.match(/^\/inquiries\/([0-9a-f-]{36})$/))) job = inquiry(m[1]);
    else if (p === "/clients") job = clients();
    else if ((m = p.match(/^\/clients\/(new|[0-9a-f-]{36})$/))) job = client(m[1]);
    else if (p === "/invoices") job = invoices(r.query);
    else if ((m = p.match(/^\/invoices\/(new|[0-9a-f-]{36})$/))) job = invoice(m[1], r.query);
    else if (p === "/services") job = servicesView();
    else if (p === "/settings") job = settings();
    else { render(h("p", { text: "Page not found." })); return; }
    if (job && job.catch) job.catch(fail);
  }

  window.addEventListener("hashchange", route);
  route();
})();
