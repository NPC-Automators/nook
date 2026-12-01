// L65-B: re-verify L62 mutation — dispute 0cae3bce-46bd-4e39-bcfe-b26f965a7d0d
// renders correctly: waiting_seller status + seller replies visible in the UI.
// Read-only (no new reply posted). Real Chromium headless_shell-1148, local :3000.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DISPUTE_ID = "0cae3bce-46bd-4e39-bcfe-b26f965a7d0d";
const out = { loop: 65, lane: "l65b-dispute", errors: [], disputeId: DISPUTE_ID };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
const d = await api("GET", "/seller/disputes/" + DISPUTE_ID, STOK);
out.apiDispute = { status: d.status, id: d.j.data?.id ?? null, statusField: d.j.data?.status ?? null, orderId: d.j.data?.order_id ?? null, body: JSON.stringify(d.j).slice(0, 300) };
const m = await api("GET", "/seller/disputes/" + DISPUTE_ID + "/messages", STOK);
const msgs = m.j.data ?? m.j.items ?? m.j ?? [];
out.apiMessages = { status: m.status, count: Array.isArray(msgs) ? msgs.length : null, roles: Array.isArray(msgs) ? msgs.map((x) => x.author_role ?? x.role) : null, lastBody: Array.isArray(msgs) && msgs.length ? String(msgs[msgs.length - 1].body ?? "").slice(0, 120) : null };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=returns&sub=disputes", { waitUntil: "domcontentloaded" });
await sleep(4000);
out.rowFound = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  const row = rows.find((r) => r.innerText.includes("0cae3bce"));
  return { rows: rows.length, found: !!row, rowText: row ? row.innerText.slice(0, 220) : null };
});
if (out.rowFound.found) {
  const opened = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes("0cae3bce"));
    const b = row && [...row.querySelectorAll("button")].find((x) => /open dispute/i.test(x.innerText || ""));
    if (!b) return { btn: false };
    b.click(); return { btn: true };
  });
  await sleep(2500);
  out.opened = opened;
  out.detail = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    const main = document.querySelector("#suite-main");
    const txt = (dlg?.innerText ?? "") || (main?.innerText ?? "");
    return {
      dialogOpen: !!dlg,
      title: dlg?.querySelector("h2")?.innerText?.slice(0, 100) ?? null,
      hasWaitingSeller: /waiting on seller/i.test(txt),
      hasWaitingSellerRaw: /waiting_seller/.test(txt),
      hasSellerReply: /audit test reply/i.test(txt),
      replySnippet: (txt.match(/.{0,40}audit test reply.{0,80}/i) || [null])[0],
      hasReplyBox: !!document.querySelector("dialog[open] textarea, dialog[open] input[name='message'], #suite-main textarea"),
      textLen: txt.length,
    };
  });
  await page.keyboard.press("Escape");
}
await ctx.close();
await browser.close();
fs.writeFileSync(OUT + "l65b-dispute.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
