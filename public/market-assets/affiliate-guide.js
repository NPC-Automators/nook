/* Nook Affiliate Guide (CEO 2026-12-13).
   Simple, professional Bangla first, English through the same
   EN/বাংলা toggle as the rest of the dashboard. No invented
   promises: demo values are labeled demo, payout is a request. */
(function () {
  "use strict";

  function renderGuide(container, ctx) {
    var h = window.NookAffiliate;
    var t = (ctx && ctx.t) || h.t;
    var esc = (ctx && ctx.esc) || h.esc;

    var steps = [
      {
        title: t("1. Choose a product", "১. পণ্য বেছে নিন"),
        body: t(
          "Open the Products section. Choose a product you know well and can describe honestly.",
          "Products বিভাগ খুলুন। এমন পণ্য বেছে নিন যেটি আপনি ভালোভাবে চেনেন এবং সঠিকভাবে বর্ণনা করতে পারবেন।")
      },
      {
        title: t("2. Create your link", "২. আপনার লিংক তৈরি করুন"),
        body: t(
          "Press the link button on the product. Your personal link is created at once. You can also create a general link from My Links.",
          "পণ্যের লিংক বোতামে চাপ দিন। আপনার নিজের লিংক সঙ্গে সঙ্গে তৈরি হবে। My Links থেকেও সাধারণ লিংক তৈরি করা যায়।")
      },
      {
        title: t("3. Share the link", "৩. লিংক শেয়ার করুন"),
        body: t(
          "Share the link on Facebook, Messenger, WhatsApp or your own page. For offline sharing, open My Links, press QR code, and print it or show it on your phone.",
          "Facebook, Messenger, WhatsApp বা নিজের পেজে লিংক শেয়ার করুন। অফলাইনে শেয়ারের জন্য My Links খুলে QR কোডে চাপ দিন। ছাপিয়ে রাখুন বা ফোনে দেখান।")
      },
      {
        title: t("4. Track clicks and orders", "৪. ক্লিক ও অর্ডার দেখুন"),
        body: t(
          "Overview and My Links show clicks, orders and conversion for each link. Earnings shows pending and approved commission.",
          "Overview ও My Links-এ প্রতিটি লিংকের ক্লিক, অর্ডার ও কনভার্সন দেখা যায়। Earnings-এ অপেক্ষমাণ ও অনুমোদিত কমিশন দেখা যায়।")
      },
      {
        title: t("5. When commission is recorded", "৫. কমিশন কখন যোগ হয়"),
        body: t(
          "A click alone does not earn commission. The buyer must order, receive the product, and the return period must pass. If an order is returned or cancelled, its commission is removed.",
          "শুধু ক্লিকে কমিশন হয় না। ক্রেতাকে অর্ডার করতে হবে, পণ্য পেতে হবে এবং রিটার্নের সময় পার হতে হবে। অর্ডার ফেরত বা বাতিল হলে সেই কমিশন বাদ যাবে।")
      },
      {
        title: t("6. Request a withdrawal", "৬. উত্তোলনের অনুরোধ করুন"),
        body: t(
          "Complete KYC in Account first. Then open Payments and send a withdrawal request for your approved balance. A request is not a payment. Payout method and schedule will be announced after the final decision.",
          "আগে Account-এ KYC সম্পূর্ণ করুন। তারপর Payments খুলে অনুমোদিত ব্যালেন্সের জন্য উত্তোলনের অনুরোধ পাঠান। অনুরোধ মানেই পেমেন্ট নয়। পেআউটের মাধ্যম ও সময় চূড়ান্ত সিদ্ধান্তের পর জানানো হবে।")
      },
      {
        title: t("Demo values", "ডেমো মান"),
        body: t(
          "Commission rates, minimum withdrawal and payout method marked Demo are examples only. They are not a promise. Final values will be published after the decision.",
          "ডেমো লেখা কমিশনের হার, সর্বনিম্ন উত্তোলন ও পেআউটের মাধ্যম শুধু উদাহরণ। এগুলো কোনো প্রতিশ্রুতি নয়। চূড়ান্ত মান সিদ্ধান্তের পর প্রকাশ করা হবে।")
      },
      {
        title: t("Good practice", "ভালো অভ্যাস"),
        body: t(
          "Describe products truthfully. Do not promise a price, discount or result that Nook has not published. Clear and honest posts build trust and bring repeat buyers.",
          "পণ্যের বর্ণনা সঠিকভাবে দিন। Nook প্রকাশ করেনি এমন দাম, ছাড় বা ফলাফলের প্রতিশ্রুতি দেবেন না। পরিষ্কার ও সৎ পোস্টে আস্থা তৈরি হয় এবং ক্রেতা আবার ফিরে আসে।")
      }
    ];

    container.innerHTML =
      '<div class="af-guide">' +
      steps.map(function (s) {
        return '<section class="af-card af-guide-step"><h3>' + esc(s.title) +
          "</h3><p>" + esc(s.body) + "</p></section>";
      }).join("") +
      '<section class="af-card af-cta"><h3>' +
      esc(t("Ready to start?", "শুরু করতে প্রস্তুত?")) + "</h3><p>" +
      esc(t("Create your first link from the Products section.",
            "Products বিভাগ থেকে আপনার প্রথম লিংক তৈরি করুন।")) +
      '</p><button type="button" class="af-btn" data-guide-products>' +
      esc(t("Browse Products", "পণ্য দেখুন")) + "</button></section></div>";

    var btn = container.querySelector("[data-guide-products]");
    if (btn) {
      btn.addEventListener("click", function () {
        if (ctx && ctx.navigate) ctx.navigate("products");
      });
    }
  }

  function boot() {
    if (window.NookAffiliate && window.NookAffiliate.registerSection) {
      window.NookAffiliate.registerSection("guide", renderGuide);
      return true;
    }
    return false;
  }
  if (!boot()) {
    var tries = 0;
    var timer = setInterval(function () {
      if (boot() || ++tries > 100) clearInterval(timer);
    }, 100);
  }
})();
