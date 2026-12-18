// Affiliate plus card: confirmation rate, trending products, my
// coupons, payout calendar (Demo), fraud alerts, social connect
// fields and support tickets. Painted at the END of the Overview
// section, after earnings/KPIs/chart; other sections stay untouched.
(function () {
  "use strict";
  function lang() {
    try { return localStorage.getItem("nook-market-store-language") === "bn" ? "bn" : "en"; }
    catch (e) { return "en"; }
  }
  function T(en, bn) { return lang() === "bn" ? bn : en; }
  var token = function () {
    try { return localStorage.getItem("nook-token") || ""; } catch (e) { return ""; }
  };
  var esc = function (v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  var inflight = {};
  function api(path, opts) {
    opts = opts || {};
    /* Double-submit guard: an identical mutation already in flight is
       shared, not re-sent. */
    var method = opts.method || "GET";
    var key = method === "GET" ? null : method + " " + path + " " + JSON.stringify(opts.body || {});
    if (key && inflight[key]) return inflight[key];
    var promise = fetch(path, {
      method: opts.method || "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token(),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) { var m = (j && j.error && (j.error.message || j.error)) || "request failed"; throw new Error(typeof m === "string" ? m : "request failed"); }
        return j.data;
      });
    });
    if (key) { inflight[key] = promise; promise.then(function () { delete inflight[key]; }, function () { delete inflight[key]; }); }
    return promise;
  }
  function fb(anchor, msg, ok) {
    if (!anchor || !anchor.parentNode) return;
    var box = anchor.__afStatus && anchor.__afStatus.isConnected ? anchor.__afStatus : null;
    if (!box) {
      box = document.createElement("span");
      box.className = "af-inline-status";
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");
      if (anchor.nextSibling) anchor.parentNode.insertBefore(box, anchor.nextSibling);
      else anchor.parentNode.appendChild(box);
      anchor.__afStatus = box;
    }
    box.textContent = msg;
    box.classList.toggle("is-error", !ok);
    box.classList.toggle("is-ok", !!ok);
  }
  function fail(anchor) {
    return function (err) {
      var detail = err && err.message && err.message !== "request failed" ? " (" + err.message + ")" : "";
      fb(anchor, T("Could not save. Please try again.", "সংরক্ষণ করা যায়নি। আবার চেষ্টা করুন।") + detail, false);
    };
  }
  function applyDark() {
    var stored = null;
    try { stored = localStorage.getItem("nook-affiliate-dark"); } catch (e) {}
    if (stored === "1" || stored === "0") {
      document.body.classList.toggle("af-dark", stored === "1");
    }
  }

  var cache = null;

  /* ---- Flash campaigns with a live countdown (Part C) ----
     Campaign JSON (GET /api/v1/affiliate/campaigns, verified in
     backend list_campaigns): {id,name,description,bonus_percent|null,
     bonus_decided,starts_at|null,ends_at|null,status,joined,
     participants,my_bonus_taka}. ends_at is nullable: only a real,
     parseable date-time gets a countdown. A date-only / unparseable
     end value is shown as plain text, and a missing one says so —
     no end time is ever invented. The countdown text refreshes once
     a minute (battery), is aria-live="off" so screen readers are not
     interrupted every minute, and has no animation, so reduced-motion
     users see the same calm text update. */
  var countdownTimer = null;
  function campaignEnd(c) {
    var raw = c.ends_at || c.end_at || c.expires_at || c.end_date || c.ends_on || null;
    if (!raw) return { kind: "none", raw: null, date: null };
    var text = String(raw).trim();
    /* Date-only values carry no time of day: counting down to a
       guessed midnight would be a fake deadline, so show text only. */
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return { kind: "text", raw: text, date: null };
    var iso = text.replace(" ", "T");
    var d = new Date(iso);
    if (isNaN(d.getTime())) return { kind: "text", raw: text, date: null };
    return { kind: "time", raw: text, date: d };
  }
  function num(n) {
    try { return Number(n).toLocaleString(lang() === "bn" ? "bn-BD" : "en-GB"); }
    catch (e) { return String(n); }
  }
  function countdownText(endDate, now) {
    var ms = endDate.getTime() - (now || Date.now());
    if (ms <= 0) return T("Ended", "শেষ হয়ে গেছে");
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return T("Ends in under 1 minute", "১ মিনিটের কম সময়ে শেষ হবে");
    var days = Math.floor(mins / 1440);
    var hrs = Math.floor((mins % 1440) / 60);
    var rest = mins % 60;
    var parts = [];
    if (days) parts.push(num(days) + " " + T(days === 1 ? "day" : "days", "দিন"));
    if (hrs) parts.push(num(hrs) + " " + T(hrs === 1 ? "hr" : "hrs", "ঘণ্টা"));
    if (rest || !parts.length) parts.push(num(rest) + " " + T(rest === 1 ? "min" : "mins", "মিনিট"));
    return T("Ends in ", "শেষ হতে বাকি ") + parts.join(" ");
  }
  function fmtEndDate(d) {
    try {
      return d.toLocaleString(lang() === "bn" ? "bn-BD" : "en-GB",
        { dateStyle: "medium", timeStyle: "short" });
    } catch (e) { return d.toISOString(); }
  }
  function tickCountdowns() {
    var nodes = document.querySelectorAll("[data-af-countdown-ends]");
    if (!nodes.length) {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      return;
    }
    if (document.hidden) return; /* refreshed on visibilitychange */
    var now = Date.now();
    nodes.forEach(function (el) {
      var d = new Date(el.getAttribute("data-af-countdown-ends"));
      if (!isNaN(d.getTime())) el.textContent = countdownText(d, now);
    });
  }
  function startCountdowns() {
    if (!document.querySelector("[data-af-countdown-ends]")) return;
    tickCountdowns();
    if (countdownTimer) return;
    /* Once a minute, never per second. */
    countdownTimer = setInterval(tickCountdowns, 60000);
    document.addEventListener("visibilitychange", tickCountdowns);
  }
  function flashCard(c) {
    var end = campaignEnd(c);
    var bonus = c.bonus_decided && c.bonus_percent != null
      ? "+" + esc(c.bonus_percent) + "% " + T("bonus", "বোনাস")
      : T("Bonus not decided yet (Demo)", "বোনাস এখনো ঠিক হয়নি (ডেমো)");
    var when;
    if (end.kind === "time") {
      when = '<p class="af-countdown" aria-live="off">' +
        '<time data-af-countdown-ends="' + esc(end.date.toISOString()) +
        '" datetime="' + esc(end.date.toISOString()) + '">' +
        esc(countdownText(end.date)) + "</time></p>" +
        '<p class="af-flash-ends">' + T("Ends:", "শেষ হবে:") + " " + esc(fmtEndDate(end.date)) + "</p>";
    } else if (end.kind === "text") {
      when = '<p class="af-flash-ends">' + T("Ends:", "শেষ হবে:") + " " + esc(end.raw) + "</p>";
    } else {
      when = '<p class="af-flash-ends">' +
        T("No end date announced yet.", "এখনো শেষের তারিখ জানানো হয়নি।") + "</p>";
    }
    return '<article class="af-flash-card"><h5>' + esc(c.name) + "</h5>" +
      (c.description ? "<p>" + esc(c.description) + "</p>" : "") +
      "<p><strong>" + bonus + "</strong> · " + esc(num(c.participants || 0)) + " " +
      T("joined", "যোগ দিয়েছেন") +
      (c.joined ? " · <strong>" + T("You joined", "আপনি যোগ দিয়েছেন") + "</strong>" : "") +
      (c.my_bonus_taka ? " · " + T("Your bonus", "আপনার বোনাস") + ": ৳" + esc(c.my_bonus_taka) : "") +
      "</p>" + when + "</article>";
  }
  function loadCampaigns(holder) {
    var box = holder.querySelector("#af-flash-campaigns-body");
    if (!box) return;
    api("/api/v1/affiliate/campaigns").then(function (d) {
      if (!box.isConnected) return;
      var rows = (d && d.campaigns) || [];
      box.innerHTML = rows.length
        ? '<div class="af-flash-grid">' + rows.map(flashCard).join("") + "</div>" +
          '<p class="af-flash-note">' + T(
            "Join or leave campaigns from Growth tools. Countdowns use the end time set by Nook and update every minute.",
            "গ্রোথ টুলস থেকে ক্যাম্পেইনে যোগ দিন। কাউন্টডাউন Nook-এর ঠিক করা শেষ সময় অনুযায়ী প্রতি মিনিটে হালনাগাদ হয়।") + "</p>"
        : '<div class="af-empty"><strong>' + T("No active flash campaign yet", "এখনো কোনো সক্রিয় ফ্ল্যাশ ক্যাম্পেইন নেই") +
          "</strong><p>" + T("When Nook starts a campaign, its real end time and countdown will appear here.",
            "Nook ক্যাম্পেইন শুরু করলে এখানে আসল শেষ সময় ও কাউন্টডাউন দেখা যাবে।") + "</p></div>";
      startCountdowns();
    }).catch(function () {
      if (!box.isConnected) return;
      box.innerHTML = '<div class="af-empty"><strong>' +
        T("Campaigns could not be loaded", "ক্যাম্পেইন লোড করা যায়নি") + "</strong><p>" +
        T("Please refresh and try again.", "পেজ রিফ্রেশ করে আবার চেষ্টা করুন।") + "</p>" +
        '<button type="button" class="af-btn af-btn-quiet" data-af-flash-retry>' +
        T("Try again", "আবার চেষ্টা করুন") + "</button></div>";
      var retry = box.querySelector("[data-af-flash-retry]");
      if (retry) retry.addEventListener("click", function () {
        box.innerHTML = '<div class="af-skeleton af-skeleton-sm" role="status" aria-label="' +
          T("Loading campaigns", "ক্যাম্পেইন লোড হচ্ছে") + '"></div>';
        loadCampaigns(holder);
      });
    });
  }

  function field(name, label, value, extra) {
    return '<label style="display:block;margin:4px 0">' + esc(label) +
      '<input name="' + name + '" placeholder="' + esc(label) + '" value="' + esc(value || "") + '"' +
      (extra || "") + ' style="display:block;margin:4px 0;width:100%;box-sizing:border-box;min-height:44px"></label>';
  }
  function cardHTML(d) {
    var c = d.confirmation || {};
    var alerts = (d.fraud_alerts || []).map(function (a) {
      return '<p class="af-inline-status is-error" role="alert">⚠ ' + esc(a.message) + "</p>";
    }).join("");
    var trending = (d.trending_products || []).slice(0, 5).map(function (p) {
      return "<li>" + esc(p.name) + " — ৳" + esc(p.price) +
        " (" + T("clicks", "ক্লিক") + " " + esc(p.clicks_7d) + ", " +
        T("orders", "অর্ডার") + " " + esc(p.orders_7d) + " / " + T("7 days", "৭ দিন") + ")</li>";
    }).join("") || "<li>" + T("No trending data yet.", "এখনো ট্রেন্ডিং তথ্য নেই।") + "</li>";
    var coupons = (d.coupons || []).map(function (cp) {
      return "<li><b>" + esc(cp.code) + "</b> — " + esc(cp.store_name) + ": " +
        esc(cp.discount_percent) + T("% off", "% ছাড়") + " (" + T("up to", "সর্বোচ্চ") +
        " ৳" + esc(cp.max_discount_taka) + ")</li>";
    }).join("") || "<li>" + T("No seller has enabled a coupon yet.", "কোনো বিক্রেতা এখনো কুপন চালু করেননি।") + "</li>";
    var s = d.social || {};
    var payout = d.payout_calendar || {};
    return (
      '<div class="af-card" id="af-plus-card" style="margin-bottom:16px">' +
      "<h3>" + T("Confirmation rate", "নিশ্চিতকরণের হার") + ": " + esc(c.confirmation_rate) + "%</h3>" +
      "<p>" + T("Orders", "অর্ডার") + " " + esc(c.total_orders) + " · " +
      T("Confirmed", "নিশ্চিত") + " " + esc(c.confirmed) + " · " +
      T("Cancelled", "বাতিল") + " " + esc(c.cancelled) + " · " +
      T("Pending", "অপেক্ষমাণ") + " " + esc(c.pending) + "</p>" +
      alerts +
      "<h4>" + T("Trending products (7 days)", "ট্রেন্ডিং পণ্য (৭ দিন)") + "</h4><ul>" + trending + "</ul>" +
      "<h4>" + T("Flash campaigns", "ফ্ল্যাশ ক্যাম্পেইন") + '</h4><div id="af-flash-campaigns-body">' +
      '<div class="af-skeleton af-skeleton-sm" role="status" aria-label="' +
      T("Loading campaigns", "ক্যাম্পেইন লোড হচ্ছে") + '"></div></div>' +
      "<h4>" + T("My coupon codes", "আমার কুপন কোড") + "</h4><ul>" + coupons + "</ul>" +
      "<p>" + T(
        "When a buyer uses your coupon, the sale counts under your name. The seller sets the discount, up to 5%.",
        "ক্রেতা আপনার কুপন ব্যবহার করলে বিক্রয় আপনার নামে গণনা হবে। ছাড়ের পরিমাণ বিক্রেতা ঠিক করেন, সর্বোচ্চ ৫%।"
      ) + "</p>" +
      "<h4>" + T("Payout calendar (Demo)", "পেআউট ক্যালেন্ডার (ডেমো)") + "</h4><p>" +
      T("Next payout:", "পরবর্তী পেআউট:") + " " + esc((payout.next || []).join(", ")) + ". " +
      esc(payout.note) + "</p>" +
      "<h4>" + T("Connect your social accounts", "সামাজিক অ্যাকাউন্ট যুক্ত করুন") + "</h4>" +
      '<form id="af-plus-social">' +
      field("facebook_page", T("Facebook page link", "ফেসবুক পেজের লিংক"), s.facebook_page) +
      field("instagram", T("Instagram link", "ইনস্টাগ্রাম লিংক"), s.instagram) +
      field("youtube", T("YouTube link", "ইউটিউব লিংক"), s.youtube) +
      field("website", T("Website link", "ওয়েবসাইট লিংক"), s.website) +
      field("followers", T("Number of followers", "ফলোয়ারের সংখ্যা"),
        s.followers == null ? "" : s.followers, ' type="number" min="0"') +
      '<button class="af-btn" type="submit">' + T("Save social accounts", "সামাজিক অ্যাকাউন্ট সংরক্ষণ করুন") + "</button></form>" +
      "<h4>" + T("Support ticket", "সহায়তা টিকিট") + "</h4>" +
      '<form id="af-plus-ticket">' +
      '<label style="display:block;margin:4px 0">' + T("Subject", "বিষয়") +
      '<input name="subject" placeholder="' + T("Subject", "বিষয়") + '" required style="display:block;margin:4px 0;width:100%;box-sizing:border-box;min-height:44px"></label>' +
      '<label style="display:block;margin:4px 0">' + T("Describe your problem", "আপনার সমস্যা লিখুন") +
      '<textarea name="body" placeholder="' + T("Describe your problem", "আপনার সমস্যা লিখুন") + '" required style="display:block;margin:4px 0;width:100%;box-sizing:border-box;min-height:44px"></textarea></label>' +
      '<button class="af-btn" type="submit">' + T("Send ticket", "টিকিট পাঠান") + "</button></form>" +
      '<div id="af-plus-tickets"></div>' +
      "</div>"
    );
  }

  function loadTickets(el) {
    return api("/api/v1/affiliate/support-tickets").then(function (d) {
      var box = el.querySelector("#af-plus-tickets");
      if (!box) return;
      box.innerHTML = (d.tickets || []).map(function (t) {
        var msgs = (t.messages || []).map(function (m) {
          return "<p><b>" + esc(m.sender === "admin" ? T("Nook support", "Nook সহায়তা") : T("You", "আপনি")) +
            ":</b> " + esc(m.body) + "</p>";
        }).join("");
        return '<div style="border-top:1px solid var(--line,#ddd);padding:8px 0"><b>' +
          esc(t.subject) + "</b> (" + esc(t.status) + ")" + msgs +
          '<form class="af-plus-reply" data-id="' + esc(t.id) + '">' +
          '<input name="body" aria-label="' + T("Write a reply", "উত্তর লিখুন") + '" placeholder="' +
          T("Write a reply", "উত্তর লিখুন") + '" required style="min-height:44px"> ' +
          '<button class="af-btn" type="submit">' + T("Reply", "উত্তর দিন") + "</button></form></div>";
      }).join("") || "<p>" + T("No support tickets yet.", "এখনো কোনো সহায়তা টিকিট নেই।") + "</p>";
      box.querySelectorAll(".af-plus-reply").forEach(function (f) {
        f.addEventListener("submit", function (e) {
          e.preventDefault();
          api("/api/v1/affiliate/support-tickets/" + f.dataset.id + "/reply", {
            method: "POST",
            body: { body: f.body.value },
          }).then(function () {
            return loadTickets(el).then(function () {
              var fresh = el.querySelector('.af-plus-reply[data-id="' + f.dataset.id + '"]');
              fb(fresh || f, T("Reply sent.", "উত্তর পাঠানো হয়েছে।"), true);
            });
          }).catch(fail(f));
        });
      });
    }).catch(function () {
      var box = el.querySelector("#af-plus-tickets");
      if (box) box.innerHTML = "<p>" + T("Tickets could not be loaded. Please try again later.",
        "টিকিট লোড করা যায়নি। পরে আবার চেষ্টা করুন।") + "</p>";
    });
  }

  // Keep heading + plus + studio as the last blocks of Overview.
  function ensureOrder(content) {
    var heading = document.getElementById("af-more-tools-heading");
    var plus = document.getElementById("af-plus-holder");
    var studio = document.getElementById("af-studio-holder");
    if (!plus && !studio) return;
    if (!heading) {
      heading = document.createElement("h2");
      heading.id = "af-more-tools-heading";
      heading.className = "af-more-tools-heading";
    }
    var label = T("More tools", "আরও টুলস");
    if (heading.textContent !== label) heading.textContent = label;
    var wanted = [heading, plus, studio].filter(Boolean);
    var kids = Array.from(content.children);
    var tail = kids.slice(kids.length - wanted.length);
    var settled = tail.length === wanted.length && tail.every(function (el, i) { return el === wanted[i]; });
    if (!settled) wanted.forEach(function (el) { content.appendChild(el); });
  }

  var painting = false, plusFailed = false;
  function paint() {
    if (painting) return;
    painting = true;
    try {
      applyDark();
      var content = document.getElementById("af-content");
      if (!content) return;
      ensureOrder(content);
      if (plusFailed || document.getElementById("af-plus-card") || document.getElementById("af-plus-holder")) return;
      var section = new URLSearchParams(location.search).get("section") || "dashboard";
      if (section !== "dashboard" || !token()) return;
      var holder = document.createElement("div");
      holder.id = "af-plus-holder";
      content.appendChild(holder);
      ensureOrder(content);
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
          }).then(function () {
            cache = null;
            fb(sf, T("Social accounts saved.", "সামাজিক অ্যাকাউন্ট সংরক্ষণ করা হয়েছে।"), true);
          }).catch(fail(sf));
        });
        var tf = holder.querySelector("#af-plus-ticket");
        tf.addEventListener("submit", function (e) {
          e.preventDefault();
          api("/api/v1/affiliate/support-tickets", {
            method: "POST",
            body: { subject: tf.subject.value, body: tf.body.value },
          }).then(function () {
            tf.reset();
            fb(tf, T("Ticket sent. Our support team will reply.", "টিকিট পাঠানো হয়েছে। আমাদের সহায়তা দল উত্তর দেবে।"), true);
            loadTickets(holder);
          }).catch(fail(tf));
        });
        loadTickets(holder);
        loadCampaigns(holder);
        ensureOrder(content);
      };
      if (cache) { render(cache); return; }
      api("/api/v1/affiliate/plus").then(function (d) {
        cache = d;
        render(d);
      }).catch(function () {
        plusFailed = true;
        holder.remove();
        var heading = document.getElementById("af-more-tools-heading");
        if (heading && !document.getElementById("af-studio-holder")) heading.remove();
      });
    } finally {
      painting = false;
    }
  }

  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  paint();
})();
