/* Nook Affiliate Center — Payments section (worker 5/5).
   Shell contract: window.NookAffiliate.registerSection("payments", fn),
   fn(container, ctx), ctx = {api, t, esc, money, toast, navigate, me}.
   Styles: affiliate-money.css (.affm-*), existing Nook tokens only.

   Backend contract (affiliate payments worker):
     GET  /api/v1/affiliate/payments
          -> {available_taka, pending_taka, min_withdrawal_taka|null,
              payouts_live, methods:[{id,kind,label,last4,is_default}],
              withdrawals:[{id,amount_taka,method_label,status,
                            created_at,processed_at}]}
     POST /api/v1/affiliate/withdrawals {amount_taka, method_id?}
          -> 201 pending record; 409 duplicate pending; 400 validation.
   Payment methods reuse the existing account API (suite-data.js
   getPaymentMethods/addPaymentMethod/setDefaultPaymentMethod/
   deletePaymentMethod): POST /api/v1/payment-methods {kind,label,last4,
   is_default} — kind bkash|nagad|card|cod, last4 exactly 4 digits when
   given, never a full number. Those records are masked label+last4 only.

   Honesty: while payouts_live is false the banner says so plainly, no
   payment date is promised, and success shows only after the server
   answers 201 (ctx.api resolves) with the returned reference + status. */
(function () {
  "use strict";

  function register(fn) {
    if (window.NookAffiliate && typeof window.NookAffiliate.registerSection === "function") {
      window.NookAffiliate.registerSection("payments", fn);
      return;
    }
    /* Shell not loaded yet: queue + brief poll so load order cannot
       silently drop the section. */
    (window.__NookAffiliateQueue = window.__NookAffiliateQueue || []).push(["payments", fn]);
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (window.NookAffiliate && typeof window.NookAffiliate.registerSection === "function") {
        clearInterval(timer);
        window.NookAffiliate.registerSection("payments", fn);
      } else if (tries >= 50) clearInterval(timer);
    }, 100);
  }

  register(function paymentsSection(container, ctx) {
    var api = ctx.api, t = ctx.t, esc = ctx.esc, toast = ctx.toast || function () {};
    var money = typeof ctx.money === "function" ? ctx.money : function (n) { return "৳" + n; };
    var isBn = t("en", "bn") === "bn";
    var state = { data: null, filter: "all", submitting: false, adding: false, busyId: null, result: null, error: "",
      statement: null, statementLoading: false, statementError: "" };
    var alive = true;

    function fmtDate(v) {
      if (!v) return "—";
      var d = new Date(v);
      if (isNaN(d.getTime())) return String(v);
      return d.toLocaleString(isBn ? "bn-BD" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
    }
    function statusLabel(s) {
      var map = {
        pending: t("Pending", "অপেক্ষমাণ"),
        approved: t("Approved", "অনুমোদিত"),
        processing: t("Processing", "প্রক্রিয়াধীন"),
        paid: t("Paid", "পরিশোধিত"),
        completed: t("Completed", "সম্পন্ন"),
        rejected: t("Rejected", "প্রত্যাখ্যাত"),
        cancelled: t("Cancelled", "বাতিল"),
        failed: t("Failed", "ব্যর্থ"),
      };
      return map[String(s || "").toLowerCase()] || String(s || "—");
    }
    function statusTone(s) {
      s = String(s || "").toLowerCase();
      if (s === "paid" || s === "completed" || s === "approved") return "ok";
      if (s === "rejected" || s === "cancelled" || s === "failed") return "bad";
      return "wait";
    }
    function kindLabel(k) {
      var map = { bkash: "bKash", nagad: "Nagad", card: t("Card", "কার্ড"), cod: t("Cash on delivery", "ক্যাশ অন ডেলিভারি"), bank: t("Bank", "ব্যাংক") };
      return map[String(k || "").toLowerCase()] || String(k || "");
    }
    function methodText(m) {
      var parts = [kindLabel(m.kind), m.label].filter(Boolean);
      var base = parts.join(" · ");
      return m.last4 ? base + " •••• " + m.last4 : base;
    }

    /* ---- Print / PDF (Part C): receipt per payout + statement ----
       Opens a clean print-friendly window and calls window.print()
       (the browser dialog is where PDF is saved). If pop-ups are
       blocked, the same content is placed in #af-print-area on this
       page and window.print() runs here instead (print CSS in
       affiliate-studio.css shows only that area). Labels stay honest:
       while payouts are not live, or a request is not paid/completed,
       the document says it is a request record, not proof of payment.
       Statement data: GET /api/v1/affiliate/statement ->
       {total_taka, rows:[{id,order_ref,product_name,amount_taka,
       status,created_at}], print_note}. It carries no tax/VAT fields,
       so no tax figure is invented. */
    function payoutsLive() { return !!(state.data && state.data.payouts_live); }
    function honestyNote() {
      return payoutsLive() ? "" : t(
        "Payouts are not live yet (Demo stage). This document records the request and its server status only; it is not proof that money was sent, and no payment date is promised.",
        "পেআউট এখনো চালু হয়নি (ডেমো পর্যায়)। এই নথি শুধু আবেদন ও সার্ভারের অবস্থা দেখায়; এটি টাকা পাঠানোর প্রমাণ নয় এবং পেমেন্টের কোনো তারিখের প্রতিশ্রুতি দেওয়া হয় না।");
    }
    function printDoc(title, bodyHtml) {
      var doc = "<!doctype html><html lang=\"" + (isBn ? "bn" : "en") + "\"><head><meta charset=\"utf-8\">" +
        "<title>" + esc(title) + "</title><style>" +
        "body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#19191f;margin:32px;line-height:1.55}" +
        "h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:22px 0 8px}" +
        ".muted{color:#55565e;font-size:13px}.note{border:1px solid #e8c9a8;background:#fff7f2;" +
        "border-radius:10px;padding:12px 14px;font-size:13px;margin:16px 0}" +
        "table{width:100%;border-collapse:collapse;font-size:13px;margin:10px 0}" +
        "th,td{text-align:left;padding:8px;border-bottom:1px solid #e5e5e8;vertical-align:top}" +
        ".num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}" +
        "dl{display:grid;grid-template-columns:180px 1fr;gap:6px 16px;font-size:14px}" +
        "dt{color:#55565e;font-weight:700}dd{margin:0;overflow-wrap:anywhere}" +
        "@media print{body{margin:12mm}}" +
        "</style></head><body>" + bodyHtml +
        '<p class="muted">' + esc(t("Generated from your Nook Affiliate Dashboard on ",
          "আপনার Nook অ্যাফিলিয়েট ড্যাশবোর্ড থেকে তৈরি: ")) + esc(fmtDate(new Date().toISOString())) + "</p>" +
        "</body></html>";
      var win = null;
      try { win = window.open("", "_blank"); } catch (e) { win = null; }
      if (win && win.document) {
        win.document.open();
        win.document.write(doc);
        win.document.close();
        win.focus();
        setTimeout(function () { try { win.print(); } catch (e) {} }, 300);
        return true;
      }
      var area = document.getElementById("af-print-area");
      if (!area) {
        area = document.createElement("div");
        area.id = "af-print-area";
        document.body.appendChild(area);
      }
      area.innerHTML = bodyHtml;
      window.print();
      return false;
    }
    function receiptHtml(w) {
      var paid = ["paid", "completed"].indexOf(String(w.status || "").toLowerCase()) !== -1;
      var title = paid && payoutsLive()
        ? t("Payout receipt", "পেআউট রসিদ")
        : t("Withdrawal request receipt", "উত্তোলন আবেদনের রসিদ");
      var note = honestyNote();
      if (!note && !paid) note = t(
        "This request is not marked paid yet, so this is a record of the request, not proof of payment.",
        "এই আবেদন এখনো পরিশোধিত হিসেবে চিহ্নিত নয়, তাই এটি আবেদনের রেকর্ড, পেমেন্টের প্রমাণ নয়।");
      return "<h1>Nook — " + esc(title) + "</h1>" +
        (note ? '<div class="note">' + esc(note) + "</div>" : "") +
        "<dl>" +
        "<dt>" + esc(t("Reference", "রেফারেন্স")) + "</dt><dd>" + esc(w.id) + "</dd>" +
        "<dt>" + esc(t("Amount", "পরিমাণ")) + "</dt><dd>" + esc(money(Number(w.amount_taka) || 0)) + "</dd>" +
        "<dt>" + esc(t("Status", "অবস্থা")) + "</dt><dd>" + esc(statusLabel(w.status)) + "</dd>" +
        "<dt>" + esc(t("Method", "পদ্ধতি")) + "</dt><dd>" + esc(w.method_label || "—") + "</dd>" +
        "<dt>" + esc(t("Requested", "আবেদনের তারিখ")) + "</dt><dd>" + esc(fmtDate(w.created_at)) + "</dd>" +
        "<dt>" + esc(t("Processed", "প্রক্রিয়ার তারিখ")) + "</dt><dd>" + esc(fmtDate(w.processed_at)) + "</dd>" +
        "</dl>";
    }
    function statementSummary(d) {
      var rows = (d && d.rows) || [];
      var byStatus = {};
      var first = null, last = null;
      rows.forEach(function (r) {
        var s = String(r.status || "unknown").toLowerCase();
        if (!byStatus[s]) byStatus[s] = { count: 0, total: 0 };
        byStatus[s].count += 1;
        byStatus[s].total += Number(r.amount_taka) || 0;
        var when = r.created_at ? new Date(r.created_at).getTime() : NaN;
        if (!isNaN(when)) {
          if (first === null || when < first) first = when;
          if (last === null || when > last) last = when;
        }
      });
      return { rows: rows, byStatus: byStatus, first: first, last: last,
        total: d && d.total_taka != null ? Number(d.total_taka) : null };
    }
    function statementHtml(d) {
      var s = statementSummary(d);
      var note = honestyNote();
      var statusRows = Object.keys(s.byStatus).sort().map(function (k) {
        return "<tr><td>" + esc(statusLabel(k)) + '</td><td class="num">' + s.byStatus[k].count +
          '</td><td class="num">' + esc(money(s.byStatus[k].total)) + "</td></tr>";
      }).join("");
      var rows = s.rows.map(function (r) {
        return "<tr><td>" + esc(fmtDate(r.created_at)) + "</td><td>" +
          esc(r.product_name || r.order_ref || "—") + "</td><td>" + esc(statusLabel(r.status)) +
          '</td><td class="num">' + esc(money(Number(r.amount_taka) || 0)) + "</td></tr>";
      }).join("");
      return "<h1>Nook — " + esc(t("Affiliate statement", "অ্যাফিলিয়েট স্টেটমেন্ট")) + "</h1>" +
        (s.first !== null ? '<p class="muted">' + esc(t("Period: ", "সময়কাল: ")) +
          esc(fmtDate(new Date(s.first).toISOString())) + " — " +
          esc(fmtDate(new Date(s.last).toISOString())) + "</p>" : "") +
        (note ? '<div class="note">' + esc(note) + "</div>" : "") +
        "<h2>" + esc(t("Summary by status", "অবস্থা অনুযায়ী সারসংক্ষেপ")) + "</h2>" +
        "<table><thead><tr><th>" + esc(t("Status", "অবস্থা")) + '</th><th class="num">' +
        esc(t("Entries", "এন্ট্রি")) + '</th><th class="num">' + esc(t("Amount", "পরিমাণ")) +
        "</th></tr></thead><tbody>" + (statusRows ||
          '<tr><td colspan="3">' + esc(t("No commission entries yet.", "এখনো কোনো কমিশন এন্ট্রি নেই।")) + "</td></tr>") +
        "</tbody></table>" +
        (s.total !== null ? "<p><strong>" + esc(t("Total (pending + approved + paid): ", "মোট (অপেক্ষমাণ + অনুমোদিত + পরিশোধিত): ")) +
          esc(money(s.total)) + "</strong></p>" : "") +
        "<h2>" + esc(t("Tax summary", "কর সারসংক্ষেপ")) + "</h2><p>" + esc(t(
          "No tax or VAT deduction is shown because the statement data has no tax fields. This summary is for your own records and is not a tax certificate; keep it with your other income records and follow your own tax obligations.",
          "স্টেটমেন্টের তথ্যে করের কোনো ক্ষেত্র নেই, তাই কোনো কর বা ভ্যাট কর্তন দেখানো হয়নি। এই সারসংক্ষেপ আপনার নিজের রেকর্ডের জন্য, এটি কর সনদ নয়; আপনার অন্য আয়ের রেকর্ডের সঙ্গে রাখুন এবং নিজের করের দায়িত্ব অনুসরণ করুন।")) + "</p>" +
        "<h2>" + esc(t("Entries", "এন্ট্রি")) + "</h2>" +
        "<table><thead><tr><th>" + esc(t("Date", "তারিখ")) + "</th><th>" +
        esc(t("Product / order", "পণ্য / অর্ডার")) + "</th><th>" + esc(t("Status", "অবস্থা")) +
        '</th><th class="num">' + esc(t("Amount", "পরিমাণ")) + "</th></tr></thead><tbody>" +
        (rows || '<tr><td colspan="4">' + esc(t("No commission entries yet.", "এখনো কোনো কমিশন এন্ট্রি নেই।")) + "</td></tr>") +
        "</tbody></table>";
    }
    function loadStatement(printAfter) {
      if (state.statementLoading) return;
      state.statementLoading = true; state.statementError = ""; render();
      api("/api/v1/affiliate/statement").then(function (d) {
        state.statementLoading = false;
        state.statement = d || {};
        render();
        if (printAfter) printDoc(t("Affiliate statement", "অ্যাফিলিয়েট স্টেটমেন্ট"), statementHtml(state.statement));
      }).catch(function (err) {
        state.statementLoading = false;
        state.statementError = (err && err.message) || t(
          "The statement could not be loaded. Please try again.",
          "স্টেটমেন্ট লোড করা যায়নি। আবার চেষ্টা করুন।");
        render();
      });
    }

    function render() {
      if (!alive) return;
      var d = state.data;
      if (!d) {
        container.innerHTML = '<div class="affm"><div class="affm-card" role="status">' +
          esc(state.error || t("Loading payments…", "পেমেন্ট লোড হচ্ছে…")) +
          (state.error ? ' <button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-retry>' +
            esc(t("Try again", "আবার চেষ্টা করুন")) + "</button>" : "") + "</div></div>";
        bind();
        return;
      }
      var available = Number(d.available_taka) || 0;
      var pending = Number(d.pending_taka) || 0;
      var min = d.min_withdrawal_taka == null ? null : Number(d.min_withdrawal_taka);
      var methods = Array.isArray(d.methods) ? d.methods : [];
      var withdrawals = Array.isArray(d.withdrawals) ? d.withdrawals : [];
      var hasPending = withdrawals.some(function (w) { return String(w.status).toLowerCase() === "pending"; });
      var canRequest = available > 0 && !hasPending && !state.submitting;
      var statuses = [];
      withdrawals.forEach(function (w) { if (statuses.indexOf(w.status) === -1) statuses.push(w.status); });
      var shown = state.filter === "all" ? withdrawals
        : withdrawals.filter(function (w) { return w.status === state.filter; });

      var html = '<div class="affm">';
      html += '<div><h2>' + esc(t("Payments", "পেমেন্ট")) + '</h2><p class="affm-muted">' +
        esc(t("Your affiliate balance, payment methods and withdrawal requests.",
              "আপনার অ্যাফিলিয়েট ব্যালেন্স, পেমেন্ট পদ্ধতি ও উত্তোলনের আবেদন।")) + "</p></div>";

      if (!d.payouts_live) {
        html += '<div class="affm-banner" role="note"><strong>' +
          esc(t("Payouts are not live yet", "পেআউট এখনো চালু হয়নি")) + "</strong><p>" +
          esc(t("Payouts are not live yet — requests are recorded as pending, no payment date is promised.",
                "পেআউট এখনো চালু হয়নি — আবেদন অপেক্ষমাণ হিসেবে রেকর্ড করা হয়, পেমেন্টের কোনো তারিখের প্রতিশ্রুতি দেওয়া হয় না।")) +
          "</p></div>";
        html += '<div class="affm-banner" role="note"><strong>' +
          esc(t("Demo values", "ডেমো মান")) + "</strong><p>" +
          esc(t("Demo minimum withdrawal: ", "ডেমো সর্বনিম্ন উত্তোলন: ") +
              money(Number(d.demo_min_withdrawal_taka) || 500) + " · " +
              t("Demo payout method: ", "ডেমো পেআউটের মাধ্যম: ") +
              (d.demo_payout_method || "bkash") + ". " +
              t("Examples only, not decided yet.", "শুধু উদাহরণ, এখনো ঠিক হয়নি।")) +
          "</p></div>";
      }

      html += '<div class="affm-grid">' +
        '<section class="affm-card affm-metric" aria-label="' + esc(t("Available balance", "উত্তোলনযোগ্য ব্যালেন্স")) + '">' +
          '<span class="affm-metric-label">' + esc(t("Available to withdraw", "উত্তোলনের জন্য উপলব্ধ")) + "</span>" +
          '<span class="affm-metric-value">' + esc(money(available)) + "</span>" +
          '<span class="affm-metric-note">' + esc(min != null
            ? t("Minimum withdrawal: ", "সর্বনিম্ন উত্তোলন: ") + money(min)
            : t("No minimum withdrawal amount is set yet.", "এখনো সর্বনিম্ন উত্তোলনের পরিমাণ নির্ধারণ করা হয়নি।")) + "</span></section>" +
        '<section class="affm-card affm-metric" aria-label="' + esc(t("Pending commission", "অপেক্ষমাণ কমিশন")) + '">' +
          '<span class="affm-metric-label">' + esc(t("Pending commission", "অপেক্ষমাণ কমিশন")) + "</span>" +
          '<span class="affm-metric-value">' + esc(money(pending)) + "</span>" +
          '<span class="affm-metric-note">' + esc(t("Pending commission is not withdrawable yet.",
            "অপেক্ষমাণ কমিশন এখনো উত্তোলনযোগ্য নয়।")) + "</span></section></div>";

      /* ---- Request withdrawal ---- */
      html += '<section class="affm-card" aria-labelledby="affm-withdraw-h"><h3 id="affm-withdraw-h">' +
        esc(t("Request withdrawal", "উত্তোলনের আবেদন")) + "</h3>";
      if (state.result) {
        html += '<div class="affm-status" data-kind="success" role="status"><strong>' +
          esc(t("Withdrawal request recorded.", "উত্তোলনের আবেদন রেকর্ড করা হয়েছে।")) + "</strong><span>" +
          esc(t("Reference: ", "রেফারেন্স: ") + state.result.id + " · " +
              t("Amount: ", "পরিমাণ: ") + money(Number(state.result.amount_taka) || 0) + " · " +
              t("Status: ", "অবস্থা: ") + statusLabel(state.result.status)) + "</span><span>" +
          esc(t("This is not an instant payout. No payment date is promised.",
                "এটি তাৎক্ষণিক পেআউট নয়। পেমেন্টের কোনো তারিখের প্রতিশ্রুতি দেওয়া হয় না।")) + "</span></div>";
      }
      if (state.error) html += '<div class="affm-status" data-kind="error" role="alert">' + esc(state.error) + "</div>";
      if (available <= 0) {
        html += '<p class="affm-muted">' + esc(t(
          "You cannot request a withdrawal yet because your available balance is ৳0. Approved commission will appear here when it becomes withdrawable.",
          "আপনার উত্তোলনযোগ্য ব্যালেন্স ৳০, তাই এখন উত্তোলনের আবেদন করা যাবে না। অনুমোদিত কমিশন উত্তোলনযোগ্য হলে এখানে দেখা যাবে।")) + "</p>";
      } else if (hasPending) {
        html += '<p class="affm-muted">' + esc(t(
          "You already have a pending withdrawal request. A new request can be made after that one is processed.",
          "আপনার একটি অপেক্ষমাণ উত্তোলনের আবেদন ইতিমধ্যে আছে। সেটি প্রক্রিয়া শেষ হলে নতুন আবেদন করা যাবে।")) + "</p>";
      }
      html += '<form class="affm-form" data-affm-withdraw novalidate>' +
        '<div class="affm-field"><label for="affm-amount">' + esc(t("Amount (৳)", "পরিমাণ (৳)")) + "</label>" +
        '<input id="affm-amount" name="amount" type="number" inputmode="decimal" min="0" step="any" ' +
          (canRequest ? "" : "disabled") + ' aria-describedby="affm-amount-hint affm-amount-error">' +
        '<span class="affm-hint" id="affm-amount-hint">' + esc(t("Available: ", "উপলব্ধ: ") + money(available) +
          (min != null ? " · " + t("Minimum: ", "সর্বনিম্ন: ") + money(min) : "")) + "</span>" +
        '<span class="affm-error" id="affm-amount-error" hidden></span></div>' +
        '<div class="affm-field"><label for="affm-method">' + esc(t("Payment method", "পেমেন্ট পদ্ধতি")) + "</label>" +
        '<select id="affm-method" name="method_id" ' + (canRequest && methods.length ? "" : "disabled") + ">" +
        (methods.length
          ? methods.map(function (m) {
              return '<option value="' + esc(m.id) + '"' + (m.is_default ? " selected" : "") + ">" +
                esc(methodText(m)) + (m.is_default ? " — " + esc(t("Default", "ডিফল্ট")) : "") + "</option>";
            }).join("")
          : '<option value="">' + esc(t("No payment method on file", "কোনো পেমেন্ট পদ্ধতি সংরক্ষিত নেই")) + "</option>") +
        "</select>" +
        (methods.length ? "" : '<span class="affm-hint">' + esc(t(
          "Add a payment method below before requesting a withdrawal.",
          "উত্তোলনের আবেদনের আগে নিচে একটি পেমেন্ট পদ্ধতি যোগ করুন।")) + "</span>") +
        "</div>" +
        '<div class="affm-row"><button type="submit" class="affm-btn" data-affm-submit ' +
          (canRequest && methods.length ? "" : "disabled") + ">" +
          esc(state.submitting ? t("Sending…", "পাঠানো হচ্ছে…") : t("Request withdrawal", "উত্তোলনের আবেদন করুন")) +
          "</button></div></form></section>";

      /* ---- Payment methods ---- */
      html += '<section class="affm-card" aria-labelledby="affm-methods-h"><div class="affm-row-between">' +
        '<h3 id="affm-methods-h">' + esc(t("Payment methods", "পেমেন্ট পদ্ধতি")) + "</h3>" +
        '<a class="affm-link" href="/commerce.html?view=account&tab=payment">' +
          esc(t("Manage in account", "অ্যাকাউন্টে পরিচালনা করুন")) + "</a></div>" +
        '<p class="affm-muted">' + esc(t(
          "Only a label and the last 4 digits are stored — never enter a full account or card number here.",
          "শুধু একটি লেবেল ও শেষ ৪টি অঙ্ক সংরক্ষণ করা হয় — এখানে কখনো পুরো অ্যাকাউন্ট বা কার্ড নম্বর লিখবেন না।")) + "</p>";
      if (methods.length) {
        html += '<ul class="affm-list">' + methods.map(function (m) {
          var busy = state.busyId === m.id;
          return "<li><div class=\"affm-method-main\"><strong>" + esc(methodText(m)) + "</strong>" +
            (m.is_default ? '<span class="affm-badge" data-tone="ok">' + esc(t("Default", "ডিফল্ট")) + "</span>" : "") +
            '</div><div class="affm-row">' +
            (m.is_default ? "" : '<button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-default="' +
              esc(m.id) + '"' + (busy ? " disabled" : "") + ">" + esc(t("Make default", "ডিফল্ট করুন")) + "</button>") +
            '<button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-remove="' +
              esc(m.id) + '"' + (busy ? " disabled" : "") + ">" + esc(t("Remove", "সরান")) + "</button>" +
            "</div></li>";
        }).join("") + "</ul>";
      } else {
        html += '<div class="affm-empty"><strong>' + esc(t("No payment method yet", "এখনো কোনো পেমেন্ট পদ্ধতি নেই")) +
          '</strong><p class="affm-muted">' + esc(t("Add one below, or from your account payment page.",
            "নিচে একটি যোগ করুন, অথবা আপনার অ্যাকাউন্টের পেমেন্ট পেজ থেকে যোগ করুন।")) + "</p></div>";
      }
      html += '<form class="affm-form" data-affm-add-method novalidate>' +
        '<div class="affm-grid">' +
        '<div class="affm-field"><label for="affm-new-kind">' + esc(t("Type", "ধরন")) + "</label>" +
          '<select id="affm-new-kind" name="kind">' +
            '<option value="bkash">bKash</option><option value="nagad">Nagad</option>' +
            '<option value="card">' + esc(t("Card", "কার্ড")) + "</option></select></div>" +
        '<div class="affm-field"><label for="affm-new-label">' + esc(t("Label", "লেবেল")) + "</label>" +
          '<input id="affm-new-label" name="label" maxlength="60" autocomplete="off" placeholder="' +
            esc(t("e.g. My bKash", "যেমন: আমার bKash")) + '"></div>' +
        '<div class="affm-field"><label for="affm-new-last4">' + esc(t("Last 4 digits (optional)", "শেষ ৪টি অঙ্ক (ঐচ্ছিক)")) + "</label>" +
          '<input id="affm-new-last4" name="last4" inputmode="numeric" maxlength="4" autocomplete="off" ' +
            'aria-describedby="affm-last4-hint"><span class="affm-hint" id="affm-last4-hint">' +
            esc(t("Exactly 4 digits. Never the full number.", "ঠিক ৪টি অঙ্ক। কখনো পুরো নম্বর নয়।")) + "</span></div>" +
        '<label class="affm-check"><input type="checkbox" name="is_default"> ' +
          esc(t("Make this my default method", "এটিকে আমার ডিফল্ট পদ্ধতি করুন")) + "</label>" +
        "</div>" +
        '<span class="affm-error" data-affm-add-error hidden></span>' +
        '<div class="affm-row"><button type="submit" class="affm-btn affm-btn-quiet" ' +
          (state.adding ? "disabled" : "") + ">" +
          esc(state.adding ? t("Adding…", "যোগ হচ্ছে…") : t("Add payment method", "পেমেন্ট পদ্ধতি যোগ করুন")) +
          "</button></div></form></section>";

      /* ---- Withdrawal history ---- */
      html += '<section class="affm-card" aria-labelledby="affm-history-h"><div class="affm-row-between">' +
        '<h3 id="affm-history-h">' + esc(t("Withdrawal history", "উত্তোলনের ইতিহাস")) + "</h3>" +
        '<div class="affm-field" style="min-width:170px"><label for="affm-filter">' +
          esc(t("Status", "অবস্থা")) + '</label><select id="affm-filter" data-affm-filter>' +
          '<option value="all"' + (state.filter === "all" ? " selected" : "") + ">" + esc(t("All statuses", "সব অবস্থা")) + "</option>" +
          statuses.map(function (s) {
            return '<option value="' + esc(s) + '"' + (state.filter === s ? " selected" : "") + ">" + esc(statusLabel(s)) + "</option>";
          }).join("") + "</select></div></div>";
      if (!withdrawals.length) {
        html += '<div class="affm-empty"><strong>' + esc(t("No withdrawal requests yet", "এখনো কোনো উত্তোলনের আবেদন নেই")) +
          '</strong><p class="affm-muted">' + esc(t("Requests you make will appear here with their server status.",
            "আপনার করা আবেদন সার্ভারের অবস্থাসহ এখানে দেখা যাবে।")) + "</p></div>";
      } else if (!shown.length) {
        html += '<p class="affm-muted">' + esc(t("No requests with this status.", "এই অবস্থার কোনো আবেদন নেই।")) + "</p>";
      } else {
        html += '<div class="affm-table-wrap"><table class="affm-table"><thead><tr>' +
          "<th>" + esc(t("Requested", "আবেদনের তারিখ")) + "</th><th>" + esc(t("Reference", "রেফারেন্স")) + "</th>" +
          "<th>" + esc(t("Method", "পদ্ধতি")) + "</th>" +
          '<th class="affm-num">' + esc(t("Amount", "পরিমাণ")) + "</th>" +
          "<th>" + esc(t("Status", "অবস্থা")) + "</th><th>" + esc(t("Processed", "প্রক্রিয়ার তারিখ")) + "</th>" +
          "<th>" + esc(t("Receipt", "রসিদ")) + "</th>" +
          "</tr></thead><tbody>" + shown.map(function (w) {
            return "<tr><td>" + esc(fmtDate(w.created_at)) + "</td><td>" + esc(w.id) + "</td><td>" +
              esc(w.method_label || "—") + '</td><td class="affm-num">' + esc(money(Number(w.amount_taka) || 0)) +
              '</td><td><span class="affm-badge" data-tone="' + statusTone(w.status) + '">' +
              esc(statusLabel(w.status)) + "</span></td><td>" + esc(fmtDate(w.processed_at)) + "</td>" +
              '<td><button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-receipt="' +
              esc(w.id) + '" aria-label="' + esc(t("Print receipt for ", "রসিদ প্রিন্ট করুন: ") + w.id) + '">' +
              esc(t("Receipt / PDF", "রসিদ / PDF")) + "</button></td></tr>";
          }).join("") + "</tbody></table></div>";
      }
      html += "</section>";

      /* ---- Statement + tax summary (existing statement API) ---- */
      html += '<section class="affm-card" aria-labelledby="affm-statement-h"><h3 id="affm-statement-h">' +
        esc(t("Statement and tax summary", "স্টেটমেন্ট ও কর সারসংক্ষেপ")) + "</h3>" +
        '<p class="affm-muted">' + esc(t(
          "Your commission statement grouped by status, with a print / PDF copy for your records. No tax or VAT deduction is shown because the statement data has no tax fields, and this is not a tax certificate.",
          "অবস্থা অনুযায়ী আপনার কমিশন স্টেটমেন্ট, রেকর্ডের জন্য প্রিন্ট / PDF কপিসহ। স্টেটমেন্টের তথ্যে করের ক্ষেত্র নেই বলে কোনো কর বা ভ্যাট কর্তন দেখানো হয় না, এবং এটি কর সনদ নয়।")) + "</p>" +
        (d.payouts_live ? "" : '<p class="affm-muted"><strong>' +
          esc(t("Demo / payouts not live:", "ডেমো / পেআউট চালু হয়নি:")) + "</strong> " +
          esc(t("amounts below record commission status only; they do not mean money has been sent.",
                "নিচের পরিমাণ শুধু কমিশনের অবস্থা দেখায়; টাকা পাঠানো হয়েছে বোঝায় না।")) + "</p>");
      if (state.statementError) {
        html += '<div class="affm-status" data-kind="error" role="alert">' + esc(state.statementError) + "</div>";
      }
      if (state.statement) {
        var sum = statementSummary(state.statement);
        var statusKeys = Object.keys(sum.byStatus).sort();
        html += statusKeys.length
          ? '<div class="affm-table-wrap"><table class="affm-table"><thead><tr><th>' +
            esc(t("Status", "অবস্থা")) + '</th><th class="affm-num">' + esc(t("Entries", "এন্ট্রি")) +
            '</th><th class="affm-num">' + esc(t("Amount", "পরিমাণ")) + "</th></tr></thead><tbody>" +
            statusKeys.map(function (k) {
              return "<tr><td>" + esc(statusLabel(k)) + '</td><td class="affm-num">' + sum.byStatus[k].count +
                '</td><td class="affm-num">' + esc(money(sum.byStatus[k].total)) + "</td></tr>";
            }).join("") + "</tbody></table></div>" +
            (sum.total !== null ? '<p><strong>' +
              esc(t("Total (pending + approved + paid): ", "মোট (অপেক্ষমাণ + অনুমোদিত + পরিশোধিত): ") + money(sum.total)) +
              "</strong></p>" : "")
          : '<div class="affm-empty"><strong>' + esc(t("No commission entries yet", "এখনো কোনো কমিশন এন্ট্রি নেই")) +
            '</strong><p class="affm-muted">' + esc(t("Approved and pending commission will appear in your statement here.",
              "অনুমোদিত ও অপেক্ষমাণ কমিশন এখানে আপনার স্টেটমেন্টে দেখা যাবে।")) + "</p></div>";
      }
      html += '<div class="affm-row">' +
        '<button type="button" class="affm-btn affm-btn-quiet" data-affm-statement-load ' +
          (state.statementLoading ? "disabled" : "") + ">" +
          esc(state.statementLoading ? t("Loading statement…", "স্টেটমেন্ট লোড হচ্ছে…")
            : state.statement ? t("Refresh statement", "স্টেটমেন্ট হালনাগাদ করুন")
            : t("Load statement summary", "স্টেটমেন্ট সারসংক্ষেপ দেখুন")) + "</button>" +
        '<button type="button" class="affm-btn" data-affm-statement-print ' +
          (state.statementLoading ? "disabled" : "") + ">" +
          esc(t("Print statement / PDF", "স্টেটমেন্ট প্রিন্ট / PDF")) + "</button></div></section></div>";
      container.innerHTML = html;
      bind();
    }

    function fieldError(id, msg) {
      var el = container.querySelector("#" + id + "-error");
      var input = container.querySelector("#" + id);
      if (el) { el.textContent = msg || ""; el.hidden = !msg; }
      if (input) { if (msg) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid"); }
    }

    function bind() {
      var retry = container.querySelector("[data-affm-retry]");
      if (retry) retry.addEventListener("click", load);
      var filter = container.querySelector("[data-affm-filter]");
      if (filter) filter.addEventListener("change", function () { state.filter = filter.value; render(); });

      container.querySelectorAll("[data-affm-receipt]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-affm-receipt");
          var w = ((state.data && state.data.withdrawals) || []).filter(function (x) {
            return String(x.id) === String(id);
          })[0];
          if (!w) { toast(t("That payout record is no longer listed. Please refresh.",
            "সেই পেআউট রেকর্ড আর তালিকায় নেই। পেজ রিফ্রেশ করুন।")); return; }
          printDoc(t("Payout receipt", "পেআউট রসিদ") + " " + w.id, receiptHtml(w));
        });
      });
      var stmtLoad = container.querySelector("[data-affm-statement-load]");
      if (stmtLoad) stmtLoad.addEventListener("click", function () { loadStatement(false); });
      var stmtPrint = container.querySelector("[data-affm-statement-print]");
      if (stmtPrint) stmtPrint.addEventListener("click", function () {
        if (state.statement) {
          printDoc(t("Affiliate statement", "অ্যাফিলিয়েট স্টেটমেন্ট"), statementHtml(state.statement));
        } else loadStatement(true);
      });

      var form = container.querySelector("[data-affm-withdraw]");
      if (form) form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        if (state.submitting || !state.data) return; /* duplicate guard */
        var available = Number(state.data.available_taka) || 0;
        var min = state.data.min_withdrawal_taka == null ? null : Number(state.data.min_withdrawal_taka);
        var amount = Number(form.elements.amount.value);
        var methodId = form.elements.method_id ? form.elements.method_id.value : "";
        if (!isFinite(amount) || amount <= 0) {
          fieldError("affm-amount", t("Enter an amount greater than ৳0.", "৳০-এর বেশি পরিমাণ লিখুন।"));
          form.elements.amount.focus(); return;
        }
        if (amount > available) {
          fieldError("affm-amount", t("Amount is more than your available balance of ", "পরিমাণ আপনার উপলব্ধ ব্যালেন্সের বেশি: ") + money(available) + ".");
          form.elements.amount.focus(); return;
        }
        if (min != null && amount < min) {
          fieldError("affm-amount", t("Amount is below the minimum withdrawal of ", "পরিমাণ সর্বনিম্ন উত্তোলনের কম: ") + money(min) + ".");
          form.elements.amount.focus(); return;
        }
        fieldError("affm-amount", "");
        state.submitting = true; state.error = ""; state.result = null; render();
        var body = { amount_taka: amount };
        if (methodId) body.method_id = methodId;
        api("/api/v1/affiliate/withdrawals", { method: "POST", body: body }).then(function (rec) {
          state.submitting = false;
          state.result = rec || {};
          toast(t("Withdrawal request recorded.", "উত্তোলনের আবেদন রেকর্ড করা হয়েছে।"));
          return load(true);
        }).catch(function (err) {
          state.submitting = false;
          state.error = err && err.status === 409
            ? t("A withdrawal request is already pending. Wait for it to be processed before making another.",
                "একটি উত্তোলনের আবেদন ইতিমধ্যে অপেক্ষমাণ আছে। আরেকটি করার আগে সেটি প্রক্রিয়া শেষ হওয়া পর্যন্ত অপেক্ষা করুন।")
            : (err && err.message) || t("The request could not be recorded. Nothing was submitted — please try again.",
                "আবেদন রেকর্ড করা যায়নি। কিছুই জমা হয়নি — আবার চেষ্টা করুন।");
          render();
          var again = container.querySelector("[data-affm-withdraw]");
          if (again) { again.elements.amount.value = amount; if (methodId) again.elements.method_id.value = methodId; }
        });
      });

      var add = container.querySelector("[data-affm-add-method]");
      if (add) add.addEventListener("submit", function (ev) {
        ev.preventDefault();
        if (state.adding) return;
        var errEl = add.querySelector("[data-affm-add-error]");
        var label = add.elements.label.value.trim();
        var last4 = add.elements.last4.value.trim();
        var problem = !label ? t("Give this method a label.", "এই পদ্ধতির একটি লেবেল দিন।")
          : (last4 && !/^\d{4}$/.test(last4))
            ? t("Last 4 digits must be exactly 4 digits — never the full number.",
                "শেষ ৪টি অঙ্ক ঠিক ৪টি অঙ্ক হতে হবে — কখনো পুরো নম্বর নয়।") : "";
        if (problem) { errEl.textContent = problem; errEl.hidden = false; return; }
        errEl.hidden = true;
        state.adding = true; render();
        api("/api/v1/payment-methods", { method: "POST", body: {
          kind: add.elements.kind.value, label: label,
          last4: last4 || undefined, is_default: !!add.elements.is_default.checked,
        } }).then(function () {
          state.adding = false;
          toast(t("Payment method added.", "পেমেন্ট পদ্ধতি যোগ হয়েছে।"));
          return load(true);
        }).catch(function (err) {
          state.adding = false;
          state.error = (err && err.message) || t("The payment method could not be added.", "পেমেন্ট পদ্ধতি যোগ করা যায়নি।");
          render();
          var againAdd = container.querySelector("[data-affm-add-method]");
          if (againAdd) { againAdd.elements.label.value = label; againAdd.elements.last4.value = last4; }
        });
      });

      container.querySelectorAll("[data-affm-default]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (state.busyId) return;
          state.busyId = btn.getAttribute("data-affm-default"); render();
          api("/api/v1/payment-methods/" + encodeURIComponent(state.busyId) + "/set-default",
            { method: "POST", body: {} }).then(function () {
              state.busyId = null; return load(true);
            }).catch(function (err) {
              state.busyId = null;
              state.error = (err && err.message) || t("Could not change the default method.", "ডিফল্ট পদ্ধতি বদলানো যায়নি।");
              render();
            });
        });
      });
      container.querySelectorAll("[data-affm-remove]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (state.busyId) return;
          if (!window.confirm(t("Remove this payment method?", "এই পেমেন্ট পদ্ধতি সরিয়ে ফেলবেন?"))) return;
          state.busyId = btn.getAttribute("data-affm-remove"); render();
          api("/api/v1/payment-methods/" + encodeURIComponent(state.busyId), { method: "DELETE" })
            .then(function () { state.busyId = null; return load(true); })
            .catch(function (err) {
              state.busyId = null;
              state.error = (err && err.message) || t("Could not remove the payment method.", "পেমেন্ট পদ্ধতি সরানো যায়নি।");
              render();
            });
        });
      });
    }

    function load(keepResult) {
      if (!keepResult) { state.data = null; state.error = ""; }
      render();
      return api("/api/v1/affiliate/payments").then(function (data) {
        state.data = data || {};
        if (!keepResult) state.error = "";
        render();
      }).catch(function (err) {
        if (!state.data) {
          state.error = (err && err.message) || t("Payments could not be loaded.", "পেমেন্ট লোড করা যায়নি।");
        }
        render();
      });
    }

    render();
    load();
    return function cleanup() { alive = false; };
  });
})();
