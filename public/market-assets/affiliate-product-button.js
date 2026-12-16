// One-click affiliate link on product page (SiteStripe-like).
(function () {
  "use strict";
  function lang() {
    try { return localStorage.getItem("nook-market-store-language") === "bn" ? "bn" : "en"; }
    catch (e) { return "en"; }
  }
  function T(en, bn) { return lang() === "bn" ? bn : en; }
  function paint() {
    var q = new URLSearchParams(location.search);
    var existing = document.getElementById("af-one-click");
    if (q.get("view") !== "product" || !q.get("id")) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      var label = T("Create my affiliate link", "আমার অ্যাফিলিয়েট লিংক তৈরি করুন");
      if (!existing.dataset.done && existing.textContent !== label) {
        existing.textContent = label;
        existing.setAttribute("aria-label", label);
      }
      return;
    }
    var token = "";
    try { token = localStorage.getItem("nook-token") || ""; } catch (e) {}
    if (!token) return;
    var b = document.createElement("button");
    b.id = "af-one-click";
    b.type = "button";
    b.textContent = T("Create my affiliate link", "আমার অ্যাফিলিয়েট লিংক তৈরি করুন");
    b.setAttribute("aria-label", b.textContent);
    b.style.cssText = "position:fixed;right:16px;bottom:86px;z-index:9999;background:#f45116;color:#fff;border:0;border-radius:999px;padding:14px 18px;font-weight:800;min-height:48px;box-shadow:0 8px 24px rgba(0,0,0,.25)";
    b.onclick = function () {
      var now = new URLSearchParams(location.search);
      var id = now.get("id");
      var fresh = "";
      try { fresh = localStorage.getItem("nook-token") || ""; } catch (e) {}
      if (!id || !fresh) {
        b.dataset.done = "1";
        b.textContent = T("Please log in first", "আগে লগইন করুন");
        return;
      }
      b.disabled = true;
      b.textContent = T("Creating link…", "লিংক তৈরি হচ্ছে…");
      fetch("/api/v1/affiliate/bulk-links", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + fresh },
        body: JSON.stringify({ product_ids: [id], sub_id: "product-page" }),
      }).then(function (r) { return r.json(); }).then(function (j) {
        var link = j && j.data && j.data.links && j.data.links[0];
        if (!link) throw new Error("no link");
        var url = location.origin + link.path;
        if (navigator.clipboard) navigator.clipboard.writeText(url).catch(function () {});
        b.dataset.done = "1";
        b.textContent = T("Link copied: ", "লিংক কপি করা হয়েছে: ") + url;
        if (navigator.share) navigator.share({ url: url, title: document.title }).catch(function () {});
      }).catch(function () {
        b.dataset.done = "1";
        b.textContent = T(
          "Link could not be created. Please check that you have an affiliate account.",
          "লিংক তৈরি করা যায়নি। আপনার অ্যাফিলিয়েট অ্যাকাউন্ট আছে কি না যাচাই করুন।"
        );
      }).then(function () { b.disabled = false; });
    };
    document.body.appendChild(b);
  }
  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  paint();
})();
