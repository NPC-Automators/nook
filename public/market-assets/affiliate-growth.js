/* Nook Affiliate Growth section (additive): creatives/banners,
   referral invite, campaigns, partner API tokens, commission tiers
   with DEMO rates, help/terms. Demo rates are labeled ডেমো/Demo
   everywhere and are never a promise. Nothing existing removed. */
(function () {
  function render(container, ctx) {
    var t = ctx.t, esc = ctx.esc, api = ctx.api;
    container.innerHTML =
      '<section class="af-growth-grid" aria-label="' + esc(t("Growth tools", "গ্রোথ টুলস")) + '">' +
      '<div class="af-growth-card" data-growth="tiers"></div><div class="af-growth-card" data-growth="creatives"></div>' +
      '<div class="af-growth-card" data-growth="referral"></div><div class="af-growth-card" data-growth="campaigns"></div>' +
      '<div class="af-growth-card" data-growth="tokens"></div><div class="af-growth-card" data-growth="help"></div></section>';
    function box(name, title, body) {
      var el = container.querySelector('[data-growth="' + name + '"]');
      if (el) el.innerHTML = '<h2>' + esc(title) + '</h2>' + body;
    }
    function demoBadge() {
      return '<strong>' + esc(t("Demo", "ডেমো")) + '</strong>';
    }
    function showError(name, title, err) {
      box(name, title, '<p role="alert">' +
        esc(t("This section could not load. Please refresh and try again.",
              "এই অংশটি লোড করা যায়নি। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।")) +
        (err && err.message ? ' <span>(' + esc(err.message) + ')</span>' : '') + '</p>');
    }
    ["tiers", "creatives", "referral", "campaigns", "tokens", "help"].forEach(function (name) {
      var el = container.querySelector('[data-growth="' + name + '"]');
      if (el) el.innerHTML = '<p>' + esc(t("Loading...", "লোড হচ্ছে...")) + '</p>';
    });
    api("/api/v1/affiliate/commission-tiers").then(function (d) {
      var rows = (d.demo_rates || []).map(function (r) {
        return '<li>' + esc(r.category_key) + ': ' + esc(String(r.rate_percent)) + '% ' +
          demoBadge() + ' — ' + esc(t(r.label_en, r.label_bn)) + '</li>';
      }).join("");
      box("tiers", t("Commission tiers", "কমিশন ধাপ"),
        '<p>' + esc(t(d.notice_en, d.notice_bn)) + '</p><ul>' + rows + '</ul>');
    }).catch(function (err) { showError("tiers", t("Commission tiers", "কমিশন ধাপ"), err); });
    if (ctx.me && ctx.me.already_signed_up) api("/api/v1/affiliate/creatives").then(function (d) {
      var banners = (d.banners || []).map(function (b) {
        return '<li>' + esc(String(b.width)) + 'x' + esc(String(b.height)) + ' — ' + esc(b.headline_bn) +
          ' (' + demoBadge() + ' ' + esc(String(b.demo_rate_percent)) + '%)</li>';
      }).join("");
      box("creatives", t("Banners and share text", "ব্যানার ও শেয়ার লেখা"),
        '<p>' + esc(d.share_text_bn) + '</p><ul>' + banners + '</ul>');
    }).catch(function (err) { showError("creatives", t("Banners and share text", "ব্যানার ও শেয়ার লেখা"), err); });
    if (!ctx.me || !ctx.me.already_signed_up) {
      var pend = '<p>' + esc(t("Register your interest first. After manual approval this will show your own code and tools. Demo rates above are examples only, not a promise.", "আগে আগ্রহ নিবন্ধন করুন। ম্যানুয়াল অনুমোদনের পর এখানে আপনার নিজের কোড ও টুল দেখা যাবে। উপরের ডেমো হার শুধু উদাহরণ, প্রতিশ্রুতি নয়।")) + '</p>';
      box("referral", t("Invite affiliates", "অ্যাফিলিয়েট আমন্ত্রণ"), pend);
      box("tokens", t("Partner API tokens", "পার্টনার API টোকেন"), pend);
      box("creatives", t("Banners and share text", "ব্যানার ও শেয়ার লেখা"), pend);
      box("campaigns", t("Campaigns", "ক্যাম্পেইন"), pend);
    } else {
    api("/api/v1/affiliate/referral").then(function (d) {
      box("referral", t("Invite affiliates", "অ্যাফিলিয়েট আমন্ত্রণ"),
        '<p>' + esc(t("Your invite code", "আপনার আমন্ত্রণ কোড")) + ': <strong>' +
        esc(d.referral_code) + '</strong></p><p>' +
        esc(t("Referred", "রেফার করা হয়েছে")) + ': ' + esc(String(d.referred_count)) +
        '</p><p>' + esc(t(d.notice_en, d.notice_bn)) + '</p>');
    }).catch(function (err) { showError("referral", t("Invite affiliates", "অ্যাফিলিয়েট আমন্ত্রণ"), err); });
    api("/api/v1/affiliate/campaigns").then(function (d) {
      var rows = (d.campaigns || []).map(function (c) {
        return '<li>' + esc(c.name) + (c.bonus_decided
          ? ' — +' + esc(String(c.bonus_percent)) + '% ' + esc(t("bonus", "বোনাস"))
          : ' — ' + esc(t("bonus not decided yet (Demo)", "বোনাস এখনো ঠিক হয়নি (ডেমো)"))) +
          ' · ' + esc(String(c.participants || 0)) + ' ' + esc(t("joined", "যোগ দিয়েছেন")) +
          (c.my_bonus_taka ? ' · ' + esc(t("Your bonus", "আপনার বোনাস")) + ': ' + esc(String(c.my_bonus_taka)) : '') +
          (c.joined
            ? ' — <strong>' + esc(t("Joined", "যোগ দেওয়া হয়েছে")) + '</strong>'
            : ' <button type="button" data-join-campaign="' + esc(c.id) + '">' +
              esc(t("Join campaign", "ক্যাম্পেইনে যোগ দিন")) + '</button>') +
          '</li>';
      }).join("");
      box("campaigns", t("Campaigns", "ক্যাম্পেইন"),
        (rows ? '<ul>' + rows + '</ul>'
             : '<p>' + esc(t("No active campaign yet.", "এখনো কোনো সক্রিয় ক্যাম্পেইন নেই।")) + '</p>') +
        '<p data-join-out></p>');
      container.querySelectorAll("[data-join-campaign]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          btn.disabled = true;
          api("/api/v1/affiliate/campaigns/" + encodeURIComponent(btn.getAttribute("data-join-campaign")) + "/join",
            { method: "POST", body: {} }).then(function (r) {
            var out = container.querySelector("[data-join-out]");
            if (out) out.textContent = t(r.notice_en, r.notice_bn);
            btn.outerHTML = '<strong>' + esc(t("Joined", "যোগ দেওয়া হয়েছে")) + '</strong>';
          }).catch(function (err) {
            btn.disabled = false;
            var out = container.querySelector("[data-join-out]");
            if (out) out.textContent = t("Could not join. Please try again.", "যোগ দেওয়া যায়নি। আবার চেষ্টা করুন।") +
              (err && err.message ? " (" + err.message + ")" : "");
          });
        });
      });
    }).catch(function (err) { showError("campaigns", t("Campaigns", "ক্যাম্পেইন"), err); });
    api("/api/v1/affiliate/api-tokens").then(function (d) {
      var rows = (d.tokens || []).map(function (x) {
        return '<li>' + esc(x.name) + (x.revoked_at
          ? ' — ' + esc(t("revoked", "বাতিল করা হয়েছে")) : '') + '</li>';
      }).join("");
      box("tokens", t("Partner API tokens", "পার্টনার API টোকেন"),
        (rows ? '<ul>' + rows + '</ul>' : '<p>' +
          esc(t("No token yet.", "এখনো কোনো টোকেন নেই।")) + '</p>') +
        '<button type="button" data-growth-token>' +
        esc(t("Create token", "টোকেন তৈরি করুন")) + '</button><p data-growth-token-out></p>');
      var btn = container.querySelector("[data-growth-token]");
      if (btn) btn.addEventListener("click", function () {
        api("/api/v1/affiliate/api-tokens", { method: "POST", body: { name: "partner-api" } })
          .then(function (r) {
            var out = container.querySelector("[data-growth-token-out]");
            if (out) out.textContent = r.token + " — " + t(r.notice_en, r.notice_bn);
          }).catch(function (err) {
            var out = container.querySelector("[data-growth-token-out]");
            if (out) out.textContent = t("Could not create token. Please try again.", "টোকেন তৈরি করা যায়নি। আবার চেষ্টা করুন।") + (err && err.message ? " (" + err.message + ")" : "");
          });
      });
    }).catch(function (err) { showError("tokens", t("Partner API tokens", "পার্টনার API টোকেন"), err); });
    }
    api("/api/v1/affiliate/help").then(function (d) {
      var rows = (d.sections || []).map(function (s) {
        return '<h3>' + esc(t(s.title_en, s.title_bn)) + '</h3><p>' +
          esc(t(s.body_en, s.body_bn)) + '</p>';
      }).join("");
      box("help", t("Help and terms", "সহায়তা ও শর্ত"),
        rows + '<p>' + esc(t(d.notice_en, d.notice_bn)) + '</p>');
    }).catch(function (err) { showError("help", t("Help and terms", "সহায়তা ও শর্ত"), err); });
  }
  if (window.NookAffiliate) window.NookAffiliate.registerSection("growth", render);
})();
