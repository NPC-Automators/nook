/* Nook Affiliate Center — Account section (worker 5/5).
   Shell contract: window.NookAffiliate.registerSection("account", fn),
   fn(container, ctx), ctx = {api, t, esc, money, toast, navigate, me}.
   Sub-tabs deep-link as ?section=account&sub=profile|kyc|notifications|support.
   Styles: affiliate-money.css (.affm-*), existing Nook tokens only.

   Reused existing APIs (suite-data.js patterns):
     Profile:       GET /api/v1/auth/me; PATCH /api/v1/auth/me {name?,phone?}
                    (email change is rejected by the backend — read-only here;
                    phone must be a BD mobile 01XXXXXXXXX or empty).
                    Affiliate record (read-only): GET /api/v1/affiliate/me
                    -> flattened {name,email,channel,code,status,...} +
                    already_signed_up.
     Notifications: GET /api/v1/notifications?per_page=&page=&read=&lang=
                    -> {items:[{id,kind,title,body,read,order_id,target_url,
                    created_at}], total,...}; POST /api/v1/notifications/:id/read;
                    POST /api/v1/notifications/read-all.
     Support:       POST /api/v1/contact {name,email,topic,message}
                    (contact.js pattern; topics order|return|payment|account|
                    selling|other; message >= 20 chars). Success only after
                    the server accepts it. Help: /commerce.html?view=help.
   KYC: there is no affiliate KYC backend. Seller KYC is a different flow
   and is NOT presented as affiliate KYC; no status is invented. */
(function () {
  "use strict";

  function register(fn) {
    if (window.NookAffiliate && typeof window.NookAffiliate.registerSection === "function") {
      window.NookAffiliate.registerSection("account", fn);
      return;
    }
    (window.__NookAffiliateQueue = window.__NookAffiliateQueue || []).push(["account", fn]);
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (window.NookAffiliate && typeof window.NookAffiliate.registerSection === "function") {
        clearInterval(timer);
        window.NookAffiliate.registerSection("account", fn);
      } else if (tries >= 50) clearInterval(timer);
    }, 100);
  }

  var SUBS = ["profile", "kyc", "notifications", "support"];

  register(function accountSection(container, ctx) {
    var api = ctx.api, t = ctx.t, esc = ctx.esc, toast = ctx.toast || function () {};
    var isBn = t("en", "bn") === "bn";
    var params = new URLSearchParams(window.location.search);
    var sub = SUBS.indexOf(params.get("sub")) !== -1 ? params.get("sub") : "profile";
    var alive = true;
    var profile = null;      /* GET /auth/me */
    var affiliate = null;    /* GET /affiliate/me (may be not-enrolled) */
    var profileError = "";
    var saving = false;
    var dirty = false;
    var notif = { items: null, filter: "all", error: "", busy: false };
    var support = { sending: false, status: "", kind: "" };

    /* L51 P3-16: localized copy only, never raw server text (500
       bodies / EN validation strings leaked EN+BN). Known BE
       validation messages map to EN+BN; 429 its own line; all else
       (5xx/network/unknown) is the caller's generic fallback. */
    function errText(err, en, bn) {
      var msg = String((err && err.message) || "").toLowerCase();
      if (msg.indexOf("phone") !== -1 && (msg.indexOf("already in use") !== -1 || msg.indexOf("already used") !== -1 || msg.indexOf("another account") !== -1))
        return t("That phone number is already in use by another account.",
          "এই ফোন নম্বরটি অন্য একটি অ্যাকাউন্টে ইতিমধ্যে ব্যবহৃত হচ্ছে।");
      if (msg.indexOf("phone must be a bd mobile") !== -1 || msg.indexOf("valid bd") !== -1)
        return t("Phone must be a Bangladeshi mobile (01XXXXXXXXX).",
          "ফোন বাংলাদেশি মোবাইল হতে হবে (01XXXXXXXXX)।");
      if (msg.indexOf("name must not be empty") !== -1 || msg.indexOf("name is required") !== -1)
        return t("Enter your name.", "আপনার নাম লিখুন।");
      if (msg.indexOf("nothing to update") !== -1)
        return t("Nothing changed yet.", "এখনো কিছু বদলায়নি।");
      if (msg.indexOf("blocked word") !== -1)
        return t("Your message contains a word that is not allowed. Please reword it and try again.",
          "আপনার বার্তায় অনুমোদিত নয় এমন একটি শব্দ আছে। শব্দ বদলে আবার চেষ্টা করুন।");
      if (msg.indexOf("message must be between") !== -1)
        return t("Write a message between 20 and 2000 characters.",
          "২০ থেকে ২০০০ অক্ষরের মধ্যে বার্তা লিখুন।");
      if (msg.indexOf("invalid email") !== -1 || msg.indexOf("valid email") !== -1)
        return t("Enter a valid email address.", "সঠিক ইমেইল ঠিকানা লিখুন।");
      if (msg.indexOf("topic must be") !== -1)
        return t("Choose a topic.", "একটি বিষয় বেছে নিন।");
      if (msg.indexOf("notification not found") !== -1)
        return t("That notification is no longer available. Refresh and try again.",
          "সেই বিজ্ঞপ্তিটি আর পাওয়া যাচ্ছে না। রিফ্রেশ করে আবার চেষ্টা করুন।");
      if (err && err.status === 429)
        return t("Too many tries — please wait a moment and try again.",
          "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।");
      if (err && err.status === 401)
        return t("Your session has expired. Please sign in again.",
          "আপনার সেশন শেষ হয়ে গেছে। আবার সাইন ইন করুন।");
      return t(en, bn);
    }

    function fmtDate(v) {
      if (!v) return "—";
      var d = new Date(v);
      if (isNaN(d.getTime())) return String(v);
      return d.toLocaleString(isBn ? "bn-BD" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
    }
    function subLabel(s) {
      return { profile: t("Profile", "প্রোফাইল"), kyc: t("KYC verification", "KYC যাচাই"),
        notifications: t("Notifications", "বিজ্ঞপ্তি"),
        support: t("Help & Support", "সহায়তা ও সাপোর্ট") }[s];
    }
    function goSub(next) {
      if (next === sub) return;
      if (dirty && !window.confirm(t(
        "You have unsaved profile changes. Leave without saving?",
        "আপনার প্রোফাইলে সংরক্ষণ না করা পরিবর্তন আছে। সংরক্ষণ না করে যাবেন?"))) return;
      dirty = false;
      sub = next;
      /* Deep link without guessing the shell's navigate() signature:
         keep ?section=account&sub=… in the URL, render locally. */
      try {
        var url = new URL(window.location.href);
        url.searchParams.set("section", "account");
        url.searchParams.set("sub", next);
        window.history.replaceState(null, "", url);
      } catch (e) { /* URL update is best-effort; the tab still works */ }
      render();
      if (sub === "notifications" && notif.items === null) loadNotifications();
    }
    function onBeforeUnload(ev) {
      if (!dirty) return;
      ev.preventDefault();
      ev.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);

    function tabsHTML() {
      return '<div class="affm-tabs" role="tablist" aria-label="' + esc(t("Account", "অ্যাকাউন্ট")) + '">' +
        SUBS.map(function (s) {
          return '<button type="button" role="tab" class="affm-tab" data-affm-sub="' + s +
            '" aria-selected="' + (s === sub) + '">' + esc(subLabel(s)) + "</button>";
        }).join("") + "</div>";
    }

    /* ---------- Profile ---------- */
    function profileHTML() {
      if (!profile) {
        return '<section class="affm-card" role="status">' +
          esc(profileError || t("Loading profile…", "প্রোফাইল লোড হচ্ছে…")) +
          (profileError ? ' <button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-retry-profile>' +
            esc(t("Try again", "আবার চেষ্টা করুন")) + "</button>" : "") + "</section>";
      }
      var aff = affiliate && affiliate.already_signed_up ? affiliate : null;
      var html = '<section class="affm-card" aria-labelledby="affm-profile-h">' +
        '<h3 id="affm-profile-h">' + esc(t("Profile settings", "প্রোফাইল সেটিংস")) + "</h3>" +
        '<form class="affm-form" data-affm-profile novalidate><div class="affm-grid">' +
        '<div class="affm-field"><label for="affm-name">' + esc(t("Full name", "পুরো নাম")) + "</label>" +
          '<input id="affm-name" name="name" maxlength="80" autocomplete="name" value="' +
            esc(profile.name || "") + '" aria-describedby="affm-name-error">' +
          '<span class="affm-error" id="affm-name-error" hidden></span></div>' +
        '<div class="affm-field"><label for="affm-email">' + esc(t("Email", "ইমেইল")) + "</label>" +
          '<input id="affm-email" type="email" value="' + esc(profile.email || "") + '" readonly ' +
            'aria-describedby="affm-email-hint">' +
          '<span class="affm-hint" id="affm-email-hint">' + esc(t(
            "Email cannot be changed here. Contact support if it must change.",
            "ইমেইল এখান থেকে বদলানো যায় না। বদলানো জরুরি হলে সাপোর্টে যোগাযোগ করুন।")) + "</span></div>" +
        '<div class="affm-field"><label for="affm-phone">' + esc(t("Phone (optional)", "ফোন (ঐচ্ছিক)")) + "</label>" +
          '<input id="affm-phone" name="phone" inputmode="tel" maxlength="11" autocomplete="tel" value="' +
            esc(profile.phone || "") + '" placeholder="01XXXXXXXXX" aria-describedby="affm-phone-hint affm-phone-error">' +
          '<span class="affm-hint" id="affm-phone-hint">' + esc(t(
            "Bangladeshi mobile: 11 digits starting with 01. Leave empty to remove.",
            "বাংলাদেশি মোবাইল: 01 দিয়ে শুরু ১১ অঙ্ক। সরাতে খালি রাখুন।")) + "</span>" +
          '<span class="affm-error" id="affm-phone-error" hidden></span></div>' +
        "</div>" +
        '<span class="affm-error" data-affm-profile-error hidden></span>' +
        '<div class="affm-row"><button type="submit" class="affm-btn" ' + (saving ? "disabled" : "") + ">" +
          esc(saving ? t("Saving…", "সংরক্ষণ হচ্ছে…") : t("Save changes", "পরিবর্তন সংরক্ষণ করুন")) + "</button>" +
          '<span class="affm-hint" data-affm-dirty' + (dirty ? "" : " hidden") + ">" +
          esc(t("Unsaved changes", "সংরক্ষণ না করা পরিবর্তন আছে")) + "</span></div></form></section>";

      html += '<section class="affm-card" aria-labelledby="affm-aff-h"><h3 id="affm-aff-h">' +
        esc(t("Affiliate record", "অ্যাফিলিয়েট রেকর্ড")) + "</h3>";
      if (!aff) {
        html += '<p class="affm-muted">' + esc(t(
          "No affiliate record was found for this account.",
          "এই অ্যাকাউন্টের জন্য কোনো অ্যাফিলিয়েট রেকর্ড পাওয়া যায়নি।")) + "</p>";
      } else {
        var rows = [
          [t("Affiliate name", "অ্যাফিলিয়েটের নাম"), aff.name],
          [t("Affiliate email", "অ্যাফিলিয়েটের ইমেইল"), aff.email],
          [t("Channel", "চ্যানেল"), aff.channel],
          [t("Affiliate code", "অ্যাফিলিয়েট কোড"), aff.code],
          [t("Status", "অবস্থা"), aff.status],
          [t("Joined", "যোগ দিয়েছেন"), aff.created_at ? fmtDate(aff.created_at) : ""],
        ];
        html += '<dl class="affm-kv">' + rows.filter(function (r) { return r[1]; }).map(function (r) {
          return "<div><dt>" + esc(r[0]) + "</dt><dd>" + esc(r[1]) + "</dd></div>";
        }).join("") + "</dl>" +
        '<p class="affm-muted">' + esc(t(
          "These affiliate details are read-only here. Ask support if something is wrong.",
          "এই অ্যাফিলিয়েট তথ্য এখানে শুধু দেখা যায়। কিছু ভুল থাকলে সাপোর্টে জানান।")) + "</p>";
      }
      return html + "</section>";
    }

    /* ---------- KYC (honest unavailable) ---------- */
    function kycHTML() {
      return '<section class="affm-card" aria-labelledby="affm-kyc-h"><h3 id="affm-kyc-h">' +
        esc(t("KYC verification", "KYC যাচাই")) + "</h3>" +
        '<div class="affm-empty"><strong>' + esc(t(
          "Affiliate KYC is not available yet", "অ্যাফিলিয়েট KYC এখনো উপলব্ধ নয়")) + "</strong>" +
        '<p class="affm-muted">' + esc(t(
          "Nook does not have an affiliate KYC check yet, so there is no KYC status to show and no documents to upload here. Seller KYC is a separate seller-only flow and does not count as affiliate verification.",
          "Nook-এ এখনো অ্যাফিলিয়েট KYC যাচাই নেই, তাই দেখানোর মতো কোনো KYC অবস্থা নেই এবং এখানে কোনো নথি আপলোড করারও সুযোগ নেই। বিক্রেতা KYC আলাদা বিক্রেতা-ভিত্তিক প্রক্রিয়া, তা অ্যাফিলিয়েট যাচাই হিসেবে গণ্য হয় না।")) + "</p>" +
        '<p class="affm-muted">' + esc(t(
          "If affiliate verification becomes required, it will appear here with the exact documents needed. Do not send identity documents through the support form.",
          "অ্যাফিলিয়েট যাচাই প্রয়োজন হলে, ঠিক কোন নথি লাগবে তা এখানেই জানানো হবে। সাপোর্ট ফর্মের মাধ্যমে পরিচয়পত্রের নথি পাঠাবেন না।")) + "</p>" +
        '<button type="button" class="affm-btn affm-btn-quiet" data-affm-sub="support">' +
          esc(t("Ask support", "সাপোর্টে জিজ্ঞেস করুন")) + "</button></div></section>";
    }

    /* ---------- Notifications ---------- */
    function notificationsHTML() {
      var html = '<section class="affm-card" aria-labelledby="affm-notif-h">' +
        '<div class="affm-row-between"><h3 id="affm-notif-h">' + esc(t("Notifications", "বিজ্ঞপ্তি")) + "</h3>" +
        '<div class="affm-row"><div class="affm-tabs" role="group" aria-label="' + esc(t("Filter", "ফিল্টার")) + '">' +
          '<button type="button" class="affm-tab" data-affm-notif-filter="all" aria-selected="' + (notif.filter === "all") + '">' +
            esc(t("All", "সব")) + "</button>" +
          '<button type="button" class="affm-tab" data-affm-notif-filter="unread" aria-selected="' + (notif.filter === "unread") + '">' +
            esc(t("Unread", "অপঠিত")) + "</button></div>" +
          '<button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-read-all ' +
            (notif.busy ? "disabled" : "") + ">" + esc(t("Mark all read", "সব পঠিত করুন")) + "</button></div></div>";
      if (notif.error) {
        html += '<div class="affm-status" data-kind="error" role="alert">' + esc(notif.error) +
          ' <button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-retry-notif>' +
          esc(t("Try again", "আবার চেষ্টা করুন")) + "</button></div>";
      }
      if (notif.items === null) {
        html += '<p class="affm-muted" role="status">' + esc(t("Loading notifications…", "বিজ্ঞপ্তি লোড হচ্ছে…")) + "</p>";
      } else if (!notif.items.length) {
        html += '<div class="affm-empty"><strong>' + esc(notif.filter === "unread"
            ? t("No unread notifications", "কোনো অপঠিত বিজ্ঞপ্তি নেই")
            : t("No notifications yet", "এখনো কোনো বিজ্ঞপ্তি নেই")) + "</strong>" +
          '<p class="affm-muted">' + esc(t("Updates about your account will appear here.",
            "আপনার অ্যাকাউন্টের হালনাগাদ এখানে দেখা যাবে।")) + "</p></div>";
      } else {
        html += '<ul class="affm-list">' + notif.items.map(function (n) {
          /* L51 P2-1: internal paths only (suite.js L42 rule) —
             //evil, /\evil, javascript:, http(s)://external and
             whitespace/control/backslash tricks render no link.
             L52 P3-24: encoded /%2f /%5c right after the leading
             slash render no link either (same-origin today, but a
             downstream decode must never turn it protocol-relative).
             L53 P3-22: encoded controls/dot-segments (/%09/ /%0a/
             /%0d/ /%2e%2e/ /..;/ /%252f%252f) also render no link:
             reject %09/%0a/%0d/%2e and %-encoded slash/backslash
             anywhere in the path part (before ?/#, so a legit
             ?next=%2Forders query value stays allowed), reject
             .. / ..; path segments, and reject a second leading
             slash after one decode layer (%252f). Legit internal
             paths (/commerce.html?view=orders, /affiliate.html?
             section=earnings) are kept. */
          var rawTarget = typeof n.target_url === "string" ? n.target_url.trim() : "";
          var targetPath = rawTarget.split(/[?#]/)[0];
          var safeTarget = rawTarget &&
            /^\/(?![\/\\])[^\s\\\u0000-\u001f\u007f]*$/i.test(rawTarget) &&
            !/%(?:09|0a|0d|2e|2f|5c)/i.test(targetPath) &&
            !/%252f|%255c/i.test(targetPath) &&
            !/(?:^|\/)\.\.(?:;[^\/]*)?(?:\/|$)/.test(targetPath)
            ? rawTarget : null;
          var link = safeTarget
            ? ' <a class="affm-link" href="' + esc(safeTarget) + '">' + esc(t("Open", "খুলুন")) + "</a>" : "";
          return "<li><div class=\"affm-row\" style=\"align-items:flex-start;flex-wrap:nowrap\">" +
            (n.read ? "" : '<span class="affm-unread-dot" aria-label="' + esc(t("Unread", "অপঠিত")) + '"></span>') +
            '<div class="affm-notif"><strong>' + esc(n.title || "") + "</strong>" +
            (n.body ? "<p>" + esc(n.body) + link + "</p>" : (link ? "<p>" + link + "</p>" : "")) +
            "<time>" + esc(fmtDate(n.created_at)) + "</time></div></div>" +
            (n.read ? '<span class="affm-badge">' + esc(t("Read", "পঠিত")) + "</span>"
              : '<button type="button" class="affm-btn affm-btn-quiet affm-btn-small" data-affm-read="' +
                esc(n.id) + '"' + (notif.busy ? " disabled" : "") + ">" +
                esc(t("Mark read", "পঠিত করুন")) + "</button>") + "</li>";
        }).join("") + "</ul>";
      }
      return html + "</section>";
    }

    /* ---------- Support ---------- */
    function supportHTML() {
      var name = (profile && profile.name) || (ctx.me && ctx.me.name) || "";
      var email = (profile && profile.email) || (ctx.me && ctx.me.email) || "";
      var topics = [
        ["account", t("My account", "আমার অ্যাকাউন্ট")],
        ["payment", t("Payment", "পেমেন্ট")],
        ["other", t("Something else", "অন্য কিছু")],
      ];
      return '<section class="affm-card" aria-labelledby="affm-support-h"><h3 id="affm-support-h">' +
        esc(t("Help & Support", "সহায়তা ও সাপোর্ট")) + "</h3>" +
        '<p class="affm-muted">' + esc(t(
          "Check the Help Center first. If you still need help, send a message — it goes to Nook's contact inbox, and any reply goes to the email you give. Nook has no support email address or phone number yet.",
          "আগে সহায়তা কেন্দ্র দেখুন। তারপরও সাহায্য লাগলে বার্তা পাঠান — এটি Nook-এর যোগাযোগ ইনবক্সে যাবে, উত্তর গেলে আপনার দেওয়া ইমেইলে যাবে। Nook-এর এখনো কোনো সাপোর্ট ইমেইল ঠিকানা বা ফোন নম্বর নেই।")) + "</p>" +
        '<div class="affm-row"><a class="affm-btn affm-btn-quiet" href="/commerce.html?view=help">' +
          esc(t("Open the Help Center", "সহায়তা কেন্দ্র খুলুন")) + "</a></div>" +
        (support.status ? '<div class="affm-status" data-kind="' + esc(support.kind) + '" role="status">' +
          esc(support.status) + "</div>" : "") +
        '<form class="affm-form" data-affm-support novalidate><div class="affm-grid">' +
        '<div class="affm-field"><label for="affm-sup-name">' + esc(t("Full name", "পুরো নাম")) + "</label>" +
          '<input id="affm-sup-name" name="name" maxlength="80" autocomplete="name" value="' + esc(name) + '"></div>' +
        '<div class="affm-field"><label for="affm-sup-email">' + esc(t("Email address", "ইমেইল ঠিকানা")) + "</label>" +
          '<input id="affm-sup-email" name="email" type="email" maxlength="200" autocomplete="email" value="' + esc(email) + '"></div>' +
        '<div class="affm-field"><label for="affm-sup-topic">' + esc(t("Topic", "বিষয়")) + "</label>" +
          '<select id="affm-sup-topic" name="topic">' + topics.map(function (o) {
            return '<option value="' + o[0] + '">' + esc(o[1]) + "</option>";
          }).join("") + "</select></div></div>" +
        '<div class="affm-field"><label for="affm-sup-message">' + esc(t("Message", "বার্তা")) + "</label>" +
          '<textarea id="affm-sup-message" name="message" maxlength="2000" aria-describedby="affm-sup-hint"></textarea>' +
          '<span class="affm-hint" id="affm-sup-hint">' + esc(t(
            "At least 20 characters. Do not include passwords, payment details or identity documents.",
            "কমপক্ষে ২০ অক্ষর। পাসওয়ার্ড, পেমেন্টের তথ্য বা পরিচয়পত্রের নথি লিখবেন না।")) + "</span></div>" +
        '<span class="affm-error" data-affm-support-error hidden></span>' +
        '<div class="affm-row"><button type="submit" class="affm-btn" ' + (support.sending ? "disabled" : "") + ">" +
          esc(support.sending ? t("Sending…", "পাঠানো হচ্ছে…") : t("Send message", "বার্তা পাঠান")) +
          "</button></div></form></section>";
    }

    function render() {
      if (!alive) return;
      var body = sub === "profile" ? profileHTML()
        : sub === "kyc" ? kycHTML()
        : sub === "notifications" ? notificationsHTML() : supportHTML();
      /* U17: shell already shows title+desc; no duplicate heading */
      container.innerHTML = '<div class="affm">' + tabsHTML() + body + "</div>";
      bind();
    }

    function setFieldError(id, msg) {
      var el = container.querySelector("#" + id + "-error");
      var input = container.querySelector("#" + id);
      if (el) { el.textContent = msg || ""; el.hidden = !msg; }
      if (input) { if (msg) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid"); }
    }

    function bind() {
      container.querySelectorAll("[data-affm-sub]").forEach(function (btn) {
        btn.addEventListener("click", function () { goSub(btn.getAttribute("data-affm-sub")); });
      });
      var retryProfile = container.querySelector("[data-affm-retry-profile]");
      if (retryProfile) retryProfile.addEventListener("click", loadProfile);
      var retryNotif = container.querySelector("[data-affm-retry-notif]");
      if (retryNotif) retryNotif.addEventListener("click", loadNotifications);

      var form = container.querySelector("[data-affm-profile]");
      if (form) {
        form.addEventListener("input", function () {
          dirty = form.elements.name.value.trim() !== (profile.name || "") ||
                  form.elements.phone.value.trim() !== (profile.phone || "");
          var tag = form.querySelector("[data-affm-dirty]");
          if (tag) tag.hidden = !dirty;
        });
        form.addEventListener("submit", function (ev) {
          ev.preventDefault();
          if (saving) return;
          var name = form.elements.name.value.trim();
          var phone = form.elements.phone.value.trim();
          var errEl = form.querySelector("[data-affm-profile-error]");
          var bad = false;
          if (!name) { setFieldError("affm-name", t("Enter your name.", "আপনার নাম লিখুন।")); bad = true; }
          else setFieldError("affm-name", "");
          if (phone && !/^01\d{9}$/.test(phone)) {
            setFieldError("affm-phone", t("Phone must be a Bangladeshi mobile (01XXXXXXXXX).",
              "ফোন বাংলাদেশি মোবাইল হতে হবে (01XXXXXXXXX)।")); bad = true;
          } else setFieldError("affm-phone", "");
          if (bad) return;
          var patch = {};
          if (name !== (profile.name || "")) patch.name = name;
          if (phone !== (profile.phone || "")) patch.phone = phone;
          if (!Object.keys(patch).length) {
            errEl.textContent = t("Nothing changed yet.", "এখনো কিছু বদলায়নি।");
            errEl.hidden = false; return;
          }
          errEl.hidden = true;
          saving = true; render();
          api("/api/v1/auth/me", { method: "PATCH", body: patch }).then(function (updated) {
            saving = false;
            if (updated && typeof updated === "object") profile = Object.assign({}, profile, updated);
            else { profile.name = name; profile.phone = phone || null; }
            dirty = false;
            toast(t("Profile saved.", "প্রোফাইল সংরক্ষণ হয়েছে।"));
            render();
          }).catch(function (err) {
            saving = false; dirty = true; render();
            var again = container.querySelector("[data-affm-profile]");
            if (again) { again.elements.name.value = name; again.elements.phone.value = phone; }
            var el = container.querySelector("[data-affm-profile-error]");
            if (el) {
              el.textContent = errText(err, "Profile could not be saved. Your changes are still here.",
                "প্রোফাইল সংরক্ষণ করা যায়নি। আপনার পরিবর্তন এখানেই আছে।");
              el.hidden = false;
            }
          });
        });
      }

      container.querySelectorAll("[data-affm-notif-filter]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          notif.filter = btn.getAttribute("data-affm-notif-filter");
          notif.items = null; render(); loadNotifications();
        });
      });
      container.querySelectorAll("[data-affm-read]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (notif.busy) return;
          notif.busy = true; render();
          var path = "/api/v1/notifications/" + encodeURIComponent(btn.getAttribute("data-affm-read")) +
            "/read" + (isBn ? "?lang=bn" : "");
          api(path, { method: "POST", body: {} }).then(function () {
            notif.busy = false; return loadNotifications();
          }).catch(function (err) {
            notif.busy = false;
            notif.error = errText(err, "Could not mark as read.", "পঠিত করা যায়নি।");
            render();
          });
        });
      });
      var readAll = container.querySelector("[data-affm-read-all]");
      if (readAll) readAll.addEventListener("click", function () {
        if (notif.busy) return;
        notif.busy = true; render();
        api("/api/v1/notifications/read-all", { method: "POST", body: {} }).then(function () {
          notif.busy = false; return loadNotifications();
        }).catch(function (err) {
          notif.busy = false;
          notif.error = errText(err, "Could not mark all as read.", "সব পঠিত করা যায়নি।");
          render();
        });
      });

      var sup = container.querySelector("[data-affm-support]");
      if (sup) sup.addEventListener("submit", function (ev) {
        ev.preventDefault();
        if (support.sending) return; /* duplicate guard */
        var errEl = sup.querySelector("[data-affm-support-error]");
        var name = sup.elements.name.value.trim();
        var email = sup.elements.email.value.trim();
        var message = sup.elements.message.value.trim();
        var problem = !name ? t("Enter your name.", "আপনার নাম লিখুন।")
          : !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? t("Enter a valid email address.", "সঠিক ইমেইল ঠিকানা লিখুন।")
          : message.length < 20 ? t("Write at least 20 characters.", "কমপক্ষে ২০ অক্ষর লিখুন।") : "";
        if (problem) { errEl.textContent = problem; errEl.hidden = false; return; }
        errEl.hidden = true;
        support.sending = true; support.status = ""; render();
        /* Re-query after render: typed values survive via the closure
           values above; the fresh form is only for the busy state. */
        api("/api/v1/contact", { method: "POST", body: {
          name: name, email: email, topic: sup.elements.topic.value, message: message,
        } }).then(function () {
          support.sending = false;
          support.kind = "success";
          support.status = t("Message sent — Nook has received it. If Nook replies, it will be to the email address you gave.",
            "বার্তা পাঠানো হয়েছে — Nook তা পেয়েছে। Nook উত্তর দিলে তা আপনার দেওয়া ইমেইল ঠিকানায় পাঠানো হবে।");
          toast(t("Message sent.", "বার্তা পাঠানো হয়েছে।"));
          render();
        }).catch(function (err) {
          support.sending = false;
          support.kind = "error";
          support.status = errText(err, "The message was not sent. Please try again.",
            "বার্তা পাঠানো হয়নি। আবার চেষ্টা করুন।");
          render();
          /* Restore typed text after the re-render so nothing is lost. */
          var again = container.querySelector("[data-affm-support]");
          if (again) {
            again.elements.name.value = name;
            again.elements.email.value = email;
            again.elements.message.value = message;
          }
        });
      });
    }

    function loadProfile() {
      profileError = "";
      render();
      var meP = api("/api/v1/auth/me").then(function (me) { profile = me || {}; })
        .catch(function (err) {
          profileError = errText(err, "Profile could not be loaded.", "প্রোফাইল লোড করা যায়নি।");
        });
      var affP = api("/api/v1/affiliate/me").then(function (rec) { affiliate = rec || null; })
        .catch(function () { affiliate = null; });
      return Promise.all([meP, affP]).then(render);
    }
    function loadNotifications() {
      notif.error = "";
      var q = "?per_page=50&page=1" + (notif.filter === "unread" ? "&read=false" : "") +
        (isBn ? "&lang=bn" : "");
      return api("/api/v1/notifications" + q).then(function (data) {
        notif.items = Array.isArray(data) ? data : (data && data.items) || [];
        render();
      }).catch(function (err) {
        notif.items = notif.items || [];
        notif.error = errText(err, "Notifications could not be loaded.", "বিজ্ঞপ্তি লোড করা যায়নি।");
        render();
      });
    }

    render();
    loadProfile();
    if (sub === "notifications") loadNotifications();
    return function cleanup() {
      alive = false;
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  });
})();
