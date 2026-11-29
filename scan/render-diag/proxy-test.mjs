import { chromium } from "playwright-core";
const proxyUrl = new URL(process.env.HTTPS_PROXY || process.env.https_proxy || "");
const PROXY = { server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}`, username: decodeURIComponent(proxyUrl.username), password: decodeURIComponent(proxyUrl.password) };
console.log("proxy server:", PROXY.server, "user:", PROXY.username, "pass-len:", PROXY.password.length);
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
for (const url of ["https://example.com/", "https://qfabo-87-81-243-119.run.pinggy-free.link/"]) {
  const ctx = await browser.newContext({ proxy: PROXY });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    console.log(url, "->", res?.status(), (await page.title()).slice(0, 60));
  } catch (e) { console.log(url, "-> ERROR", String(e).split("\n")[0].slice(0, 160)); }
  await ctx.close();
}
await browser.close();
