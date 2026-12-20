// Seller-controlled affiliate coupon (2026-12-15): seller decides
// a small discount (0-5%, default off) that affiliates can offer
// buyers for this store. Shown only on seller pages and only when
// the signed-in user actually has a store.
(function () {
  "use strict";
  if (!/(^|[/?#&])seller([/?#&=]|$)/i.test(location.pathname + location.search)) return;
  var token = "";
  try { token = sessionStorage.getItem("nook-seller-token") || ""; } catch (e) {}
  if (!token) return;
  var bn = false;
  try { bn = localStorage.getItem("nook-market-store-language") === "bn"; } catch (e) {}
  function L(en, b) { return bn ? b : en; }
  function api(method, body) {
    return fetch("/api/v1/seller/affiliate-coupon", {
      method: method,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) { var m = (j && j.error && (j.error.message || j.error)) || "failed"; throw new Error(typeof m === "string" ? m : "failed"); }
        return j.data;
      });
    });
  }
  api("GET").then(function (d) {
    var box = document.createElement("div");
    box.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:9999;background:#fff;" +
      "border:1px solid #ddd;border-radius:12px;padding:14px;box-sizing:border-box;width:min(300px,calc(100vw - 32px));" +
      "box-shadow:0 8px 24px rgba(0,0,0,.15);font-family:system-ui";
    box.innerHTML =
      "<b>" + L("Affiliate coupon discount", "অ্যাফিলিয়েট কুপন ছাড়") + "</b>" +
      "<p style='margin:6px 0'>" + L("Affiliates can offer buyers this discount on your store. You choose the percent, up to 5%. 0 means off.", "অ্যাফিলিয়েটরা আপনার দোকানে ক্রেতাদের এই ছাড় দিতে পারবেন। শতাংশ আপনি ঠিক করবেন, সর্বোচ্চ ৫%। ০ মানে বন্ধ।") + "</p>" +
      '<label for="sac-pct">' + L("Discount %", "ছাড় %") + ' <input id="sac-pct" type="number" min="0" max="5" value="' +
      (Number(d.discount_percent) || 0) + '" style="width:60px;min-height:44px"></label> ' +
      '<button id="sac-save" type="button" style="min-height:44px;padding:10px 16px">' + L("Save", "সংরক্ষণ করুন") + "</button>" +
      '<p id="sac-msg" role="status" style="margin:6px 0"></p>';
    document.body.appendChild(box);
    var saveBtn = box.querySelector("#sac-save");
    saveBtn.addEventListener("click", function () {
      if (saveBtn.disabled) return;
      var pct = Number(box.querySelector("#sac-pct").value);
      if (!Number.isFinite(pct) || pct < 0 || pct > 5) {
        box.querySelector("#sac-msg").textContent = L("Enter a value between 0 and 5%.", "০ থেকে ৫%-এর মধ্যে মান দিন।");
        return;
      }
      saveBtn.disabled = true;
      api("PUT", { discount_percent: pct }).then(function () {
        box.querySelector("#sac-msg").textContent = L("Saved: ", "সংরক্ষণ হয়েছে: ") + pct + "%";
      }).catch(function (err) {
        box.querySelector("#sac-msg").textContent = L("Could not save: ", "সংরক্ষণ করা যায়নি: ") + err.message;
      }).then(function () { saveBtn.disabled = false; });
    });
  }).catch(function () {});
})();
