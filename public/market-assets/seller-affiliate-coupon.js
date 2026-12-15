// Seller-controlled affiliate coupon (2026-12-15): seller decides
// a small discount (0-5%, default off) that affiliates can offer
// buyers for this store. Shown only on seller pages and only when
// the signed-in user actually has a store.
(function () {
  "use strict";
  if (!/(^|[/?#&])seller([/?#&=]|$)/i.test(location.pathname + location.search)) return;
  var token = "";
  try { token = localStorage.getItem("nook-token") || ""; } catch (e) {}
  if (!token) return;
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
        if (!r.ok) throw new Error("failed");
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
      "<b>Affiliate coupon discount</b>" +
      "<p style='margin:6px 0'>Affiliate buyer ke chhar dite parbe. " +
      "Apni thik korben koto %, sorbochcho 5%. 0 mane off.</p>" +
      '<label>Discount % <input id="sac-pct" type="number" min="0" max="5" value="' +
      (Number(d.discount_percent) || 0) + '" style="width:60px"></label> ' +
      '<button id="sac-save" type="button">Save</button>' +
      '<p id="sac-msg" style="margin:6px 0"></p>';
    document.body.appendChild(box);
    box.querySelector("#sac-save").addEventListener("click", function () {
      var pct = Number(box.querySelector("#sac-pct").value);
      if (!Number.isFinite(pct) || pct < 0 || pct > 5) {
        box.querySelector("#sac-msg").textContent = "0-5% er moddhe din.";
        return;
      }
      api("PUT", { discount_percent: pct }).then(function () {
        box.querySelector("#sac-msg").textContent = "Save hoise: " + pct + "%";
      }).catch(function () {
        box.querySelector("#sac-msg").textContent = "0-5% er moddhe din.";
      });
    });
  }).catch(function () {});
})();
