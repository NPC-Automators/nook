/* Nook Affiliate Growth section (additive): creatives/banners,
   referral invite, campaigns, partner API tokens, commission tiers
   with DEMO rates, help/terms. Demo rates are labeled ডেমো/Demo
   everywhere and are never a promise. Nothing existing removed. */
(function () {
  function render(container, ctx) {
    var t = ctx.t, esc = ctx.esc, api = ctx.api;
    container.innerHTML =
      '<section aria-label="' + esc(t("Growth tools", "গ্রোথ টুলস")) + '">' +
      '<div data-growth="tiers"></div><div data-growth="creatives"></div>' +
      '<div data-growth="referral"></div><div data-growth="campaigns"></div>' +
      '<div data-growth="tokens"></div><div data-growth="help"></div></section>';
    function box(name, title, body) {
      var el = container.querySelector('[data-growth="' + name + '"]');
      if (el) el.innerHTML = '<h2>' + esc(title) + '</h2>' + body;
    }
    function demoBadge() {
      return '<strong>' + esc(t("Demo", "ডেমো")) + '</strong>';
    }
    api("/affiliate/commission-tiers").then(function (d) {
      var rows = (d.demo_rates || []).map(function (r) {
        return '<li>' + esc(r.category_key) + ': ' + esc(String(r.rate_percent)) + '% ' +
          demoBadge() + ' — ' + esc(t(r.label_en, r.label_bn)) + '</li>';
      }).join("");
      box("tiers", t("Commission tiers", "কমিশন ধাপ"),
        '<p>' + esc(t(d.notice_en, d.notice_bn)) + '</p><ul>' + rows + '</ul>');
    }).catch(function () {});
    api("/affiliate/creatives").then(function (d) {
      var banners = (d.banners || []).map(function (b) {
        return '<li>' + b.width + 'x' + b.height + ' — ' + esc(b.headline_bn) +
          ' (' + demoBadge() + ' ' + esc(String(b.demo_rate_percent)) + '%)</li>';
      }).join("");
      box("creatives", t("Banners and share text", "ব্যানার ও শেয়ার লেখা"),
        '<p>' + esc(d.share_text_bn) + '</p><ul>' + banners + '</ul>');
    }).catch(function () {});
    api("/affiliate/referral").then(function (d) {
      box("referral", t("Invite affiliates", "অ্যাফিলিয়েট আমন্ত্রণ"),
        '<p>' + esc(t("Your invite code", "আপনার আমন্ত্রণ কোড")) + ': <strong>' +
        esc(d.referral_code) + '</strong></p><p>' +
        esc(t("Referred", "রেফার করা হয়েছে")) + ': ' + esc(String(d.referred_count)) +
        '</p><p>' + esc(t(d.notice_en, d.notice_bn)) + '</p>');
    }).catch(function () {});
    api("/affiliate/campaigns").then(function (d) {
      var rows = (d.campaigns || []).map(function (c) {
        return '<li>' + esc(c.name) + (c.bonus_decided
          ? ' — +' + esc(String(c.bonus_percent)) + '%'
          : ' — ' + esc(t("bonus not decided yet", "বোনাস এখনো ঠিক হয়নি"))) + '</li>';
      }).join("");
      box("campaigns", t("Campaigns", "ক্যাম্পেইন"),
        rows ? '<ul>' + rows + '</ul>'
             : '<p>' + esc(t("No active campaign yet.", "এখনো কোনো সক্রিয় ক্যাম্পেইন নেই।")) + '</p>');
    }).catch(function () {});
    api("/affiliate/api-tokens").then(function (d) {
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
        api("/affiliate/api-tokens", { method: "POST", body: { name: "partner-api" } })
          .then(function (r) {
            var out = container.querySelector("[data-growth-token-out]");
            if (out) out.textContent = r.token + " — " + t(r.notice_en, r.notice_bn);
          }).catch(function () {});
      });
    }).catch(function () {});
    api("/affiliate/help").then(function (d) {
      var rows = (d.sections || []).map(function (s) {
        return '<h3>' + esc(t(s.title_en, s.title_bn)) + '</h3><p>' +
          esc(t(s.body_en, s.body_bn)) + '</p>';
      }).join("");
      box("help", t("Help and terms", "সহায়তা ও শর্ত"),
        rows + '<p>' + esc(t(d.notice_en, d.notice_bn)) + '</p>');
    }).catch(function () {});
  }
  if (window.NookAffiliate) window.NookAffiliate.registerSection("growth", render);
})();
