// Affiliate plus card (2026-12-15): confirmation rate, trending
// products, my coupons, payout calendar (Demo), fraud alerts,
// social connect fields and support tickets. Painted at the top
// of the Overview section; other sections stay untouched.
(function () {
  "use strict";
  var token = function () {
    try { return localStorage.getItem("nook-token") || ""; } catch (e) { return ""; }
  };
  var esc = function (v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token(),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error((j && j.error) || "request failed");
        return j.data;
      });
    });
  }

  var cache = null;
  function cardHTML(d) {
    var c = d.confirmation || {};
    var alerts = (d.fraud_alerts || []).map(function (a) {
      return '<p style="color:#b3261e;margin:6px 0">⚠ ' + esc(a.message) + "</p>";
    }).join("");
    var trending = (d.trending_products || []).slice(0, 5).map(function (p) {
      return "<li>" + esc(p.name) + " — ৳" + esc(p.price) +
        " (click " + esc(p.clicks_7d) + ", order " + esc(p.orders_7d) + " / 7 din)</li>";
    }).join("") || "<li>Ekhnono trending data nai</li>";
    var coupons = (d.coupons || []).map(function (cp) {
      return "<li><b>" + esc(cp.code) + "</b> — " + esc(cp.store_name) +
        " e " + esc(cp.discount_percent) + "% chhar (sorbochcho ৳" +
        esc(cp.max_discount_taka) + ")</li>";
    }).join("") || "<li>Kono seller ekhono coupon chalu kore nai</li>";
    var s = d.social || {};
    return (
      '<div class="af-card" id="af-plus-card" style="margin-bottom:16px">' +
      "<h3>Confirmation rate: " + esc(c.confirmation_rate) + "%</h3>" +
      "<p>Order " + esc(c.total_orders) + " · Confirm " + esc(c.confirmed) +
      " · Cancel " + esc(c.cancelled) + " · Pending " + esc(c.pending) + "</p>" +
      alerts +
      "<h4>Trending product (7 din)</h4><ul>" + trending + "</ul>" +
      "<h4>Amar coupon code</h4><ul>" + coupons + "</ul>" +
      "<p>Buyer coupon use korle sale apnar name count hobe. Discount seller thik kore, sorbochcho 5%.</p>" +
      "<h4>Payout calendar (Demo)</h4><p>Porer payout: " +
      esc((d.payout_calendar.next || []).join(", ")) + ". " +
      esc(d.payout_calendar.note) + "</p>" +
      "<h4>Social connect</h4>" +
      '<form id="af-plus-social">' +
      '<input name="facebook_page" placeholder="Facebook page link" value="' + esc(s.facebook_page || "") + '" style="display:block;margin:4px 0;width:100%">' +
      '<input name="instagram" placeholder="Instagram link" value="' + esc(s.instagram || "") + '" style="display:block;margin:4px 0;width:100%">' +
      '<input name="youtube" placeholder="YouTube link" value="' + esc(s.youtube || "") + '" style="display:block;margin:4px 0;width:100%">' +
      '<input name="website" placeholder="Website link" value="' + esc(s.website || "") + '" style="display:block;margin:4px 0;width:100%">' +
      '<input name="followers" type="number" min="0" placeholder="Follower songkhya" value="' + esc(s.followers == null ? "" : s.followers) + '" style="display:block;margin:4px 0;width:100%">' +
      '<button class="af-btn" type="submit">Social save korun</button></form>' +
      "<h4>Support ticket</h4>" +
      '<form id="af-plus-ticket">' +
      '<input name="subject" placeholder="Bisoy" required style="display:block;margin:4px 0;width:100%">' +
      '<textarea name="body" placeholder="Somossa likhun" required style="display:block;margin:4px 0;width:100%"></textarea>' +
      '<button class="af-btn" type="submit">Ticket pathan</button></form>' +
      '<div id="af-plus-tickets"></div>' +
      "</div>"
    );
  }

  function loadTickets(el) {
    api("/api/v1/affiliate/support-tickets").then(function (d) {
      var box = el.querySelector("#af-plus-tickets");
      if (!box) return;
      box.innerHTML = (d.tickets || []).map(function (t) {
        var msgs = (t.messages || []).map(function (m) {
          return "<p><b>" + esc(m.sender === "admin" ? "Nook support" : "Apni") +
            ":</b> " + esc(m.body) + "</p>";
        }).join("");
        return '<div style="border-top:1px solid #ddd;padding:8px 0"><b>' +
          esc(t.subject) + "</b> (" + esc(t.status) + ")" + msgs +
          '<form class="af-plus-reply" data-id="' + esc(t.id) + '">' +
          '<input name="body" placeholder="Reply likhun" required> ' +
          '<button class="af-btn" type="submit">Reply</button></form></div>';
      }).join("");
      box.querySelectorAll(".af-plus-reply").forEach(function (f) {
        f.addEventListener("submit", function (e) {
          e.preventDefault();
          api("/api/v1/affiliate/support-tickets/" + f.dataset.id + "/reply", {
            method: "POST",
            body: { body: f.body.value },
          }).then(function () { loadTickets(el); });
        });
      });
    }).catch(function () {});
  }

  function paint() {
    var content = document.getElementById("af-content");
    if (!content || document.getElementById("af-plus-card") || document.getElementById("af-plus-holder")) return;
    var section = new URLSearchParams(location.search).get("section") || "dashboard";
    if (section !== "dashboard" || !token()) return;
    var holder = document.createElement("div");
    holder.id = "af-plus-holder";
    content.insertBefore(holder, content.firstChild);
    var render = function (d) {
      holder.innerHTML = cardHTML(d);
      var sf = holder.querySelector("#af-plus-social");
      sf.addEventListener("submit", function (e) {
        e.preventDefault();
        api("/api/v1/affiliate/social", {
          method: "PUT",
          body: {
            facebook_page: sf.facebook_page.value || null,
            instagram: sf.instagram.value || null,
            youtube: sf.youtube.value || null,
            website: sf.website.value || null,
            followers: sf.followers.value ? Number(sf.followers.value) : null,
          },
        }).then(function () { cache = null; });
      });
      var tf = holder.querySelector("#af-plus-ticket");
      tf.addEventListener("submit", function (e) {
        e.preventDefault();
        api("/api/v1/affiliate/support-tickets", {
          method: "POST",
          body: { subject: tf.subject.value, body: tf.body.value },
        }).then(function () { tf.reset(); loadTickets(holder); });
      });
      loadTickets(holder);
    };
    if (cache) { render(cache); return; }
    api("/api/v1/affiliate/plus").then(function (d) {
      cache = d;
      render(d);
    }).catch(function () { holder.remove(); });
  }

  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  paint();
})();
