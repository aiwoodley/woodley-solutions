// Client-facing invoice page: /invoice/?t=<token>
(function () {
  "use strict";
  var sheet = document.getElementById("sheet");
  var params = new URLSearchParams(location.search);
  var token = params.get("t") || "";

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === undefined || c === null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  function money(c) { return ((Number(c) || 0) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" }); }
  function fmtDate(iso) { return new Date(iso + "T12:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }); }
  function show() { sheet.textContent = ""; for (var i = 0; i < arguments.length; i++) add(sheet, arguments[i]); }

  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) { show(h("p", { text: "This invoice link isn't valid. Please check the link you were sent." })); return; }

  fetch("/api/invoice?t=" + encodeURIComponent(token), { headers: { Accept: "application/json" } })
    .then(function (r) { if (!r.ok) throw new Error(r.status === 404 ? "notfound" : "error"); return r.json(); })
    .then(function (inv) {
      document.title = "Invoice " + inv.number + " | " + inv.issuer.name;
      var payable = inv.status === "sent" || inv.status === "overdue";
      var payErr = h("p", { class: "err", role: "alert" });
      var payBtn = inv.stripe_enabled && payable && inv.balance_cents >= 50
        ? h("button", { type: "button", text: "Pay " + money(inv.balance_cents) + " by card", onclick: function () {
            payBtn.disabled = true; payErr.textContent = "";
            fetch("/api/invoice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: token }) })
              .then(function (r) { return r.json().then(function (d) { if (!r.ok || !d.url) throw new Error(d.error || "error"); return d; }); })
              .then(function (d) { location.href = d.url; })
              .catch(function () { payBtn.disabled = false; payErr.textContent = "Card payment couldn't start. Please try again, or pay by Zelle."; });
          } })
        : null;

      show(
        params.get("paid") === "1" && inv.status !== "paid"
          ? h("div", { class: "banner noprint", text: "Thanks! Your payment went through. This page will show Paid once it's confirmed." }) : null,
        h("div", { class: "head" },
          h("div", null, h("h1", { text: "Invoice" }), h("div", { class: "from" }, h("b", { text: inv.issuer.name }), "\n" + [inv.issuer.address, inv.issuer.email, inv.issuer.phone].filter(Boolean).join("\n"))),
          h("dl", { class: "meta" },
            h("dt", { text: "Invoice" }), h("dd", { text: inv.number }),
            h("dt", { text: "Issued" }), h("dd", { text: fmtDate(inv.issue_date) }),
            h("dt", { text: "Due" }), h("dd", { text: fmtDate(inv.due_date) }),
            h("dt", { text: "Status" }), h("dd", null, h("span", { class: "status " + inv.status, text: inv.status })))),
        h("div", { class: "billto" }, h("b", { text: "Bill to" }),
          [inv.bill_to.business, inv.bill_to.name, inv.bill_to.address, inv.bill_to.email].filter(Boolean).join("\n")),
        h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Description" }), h("th", { class: "num", text: "Qty" }), h("th", { class: "num", text: "Price" }), h("th", { class: "num", text: "Amount" }))),
          h("tbody", null, inv.items.map(function (it) {
            return h("tr", null, h("td", { text: it.description }), h("td", { class: "num", text: String(it.quantity) }), h("td", { class: "num", text: money(it.unit_price_cents) }), h("td", { class: "num", text: money(it.line_total_cents) }));
          }))),
        h("div", { class: "totals" },
          h("div", null, h("span", { text: "Subtotal" }), h("span", { text: money(inv.subtotal_cents) })),
          inv.discount_cents ? h("div", null, h("span", { text: "Discount" }), h("span", { text: "−" + money(inv.discount_cents) })) : null,
          h("div", { class: "grand" }, h("span", { text: "Total" }), h("span", { text: money(inv.total_cents) })),
          inv.paid_cents ? h("div", null, h("span", { text: "Paid" }), h("span", { text: "−" + money(inv.paid_cents) })) : null,
          h("div", null, h("b", { text: "Balance due" }), h("b", { text: money(inv.balance_cents) }))),
        inv.notes ? h("p", { class: "note", text: inv.notes }) : null,
        payable && inv.balance_cents > 0 ? h("section", { class: "pay" },
          h("h2", { text: "How to pay" }),
          payBtn ? h("div", { class: "noprint" }, payBtn, payErr) : null,
          inv.issuer.zelle_contact ? h("p", null, (payBtn ? "Or send " : "Send ") + money(inv.balance_cents) + " by Zelle to ", h("b", { text: inv.issuer.zelle_contact }), ". Put " + inv.number + " in the memo.") : null,
          inv.issuer.payment_note ? h("p", { class: "note", text: inv.issuer.payment_note }) : null,
          !payBtn && !inv.issuer.zelle_contact && !inv.issuer.payment_note
            ? h("p", { text: "Reply to the email this invoice came with, and we'll send payment details." }) : null) : null,
        inv.status === "void" ? h("p", { class: "muted", text: "This invoice was voided and is not payable." }) : null,
        h("div", { class: "actions noprint" }, h("button", { type: "button", class: "ghost", text: "Print or save as PDF", onclick: function () { window.print(); } }))
      );
    })
    .catch(function (e) {
      show(h("p", { text: e.message === "notfound" ? "We couldn't find this invoice. Please check the link you were sent." : "Something went wrong loading this invoice. Please try again in a minute." }));
    });
})();
