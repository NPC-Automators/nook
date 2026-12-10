/* Nook Market install prompt (PK-X1) — deferred, dismissible PWA prompt.
 *
 * - Listens for `beforeinstallprompt`, holds the event, and shows a small
 *   banner with Install + Dismiss. Nothing is shown before the browser
 *   says the site is installable, and no app-store app is ever claimed:
 *   there is no Nook app in any app store; installing adds this website
 *   to the home screen from the browser.
 * - Dismissal is persisted in localStorage (`nook-pwa-dismissed`, with a
 *   timestamp). A dismissed banner stays hidden for 30 days, then may be
 *   offered again once.
 * - Also registers the service worker (/sw.js). Safe to load on any page;
 *   no-ops when service workers or the install event are unsupported.
 */
(function () {
  if (window.__nookPwaInstalled) return;
  window.__nookPwaInstalled = true;

  const DISMISS_KEY = "nook-pwa-dismissed";
  const DISMISS_DAYS = 30;

  function dismissedRecently() {
    try {
      const raw = localStorage.getItem(DISMISS_KEY);
      if (!raw) return false;
      const at = Number(raw);
      if (!Number.isFinite(at)) return true; // Old flag without a date: honour it.
      return Date.now() - at < DISMISS_DAYS * 24 * 60 * 60 * 1000;
    } catch {
      return false;
    }
  }

  function dismiss() {
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      /* Storage unavailable (e.g. private mode): dismissal just does not
         persist for this session. */
    }
    hideBanner();
  }

  function ensureStyle() {
    if (document.getElementById("nook-pwa-style")) return;
    const style = document.createElement("style");
    style.id = "nook-pwa-style";
    style.textContent = [
      ".nook-pwa-banner{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom, 0px));z-index:1200;display:flex;flex-wrap:wrap;gap:10px;align-items:center;background:#202124;color:#fff;border-radius:12px;padding:12px 14px;box-shadow:0 8px 24px rgba(0,0,0,.3);font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}",
      ".nook-pwa-banner p{margin:0;flex:1 1 220px}",
      ".nook-pwa-banner strong{color:#fff}",
      ".nook-pwa-banner .nook-pwa-note{display:block;font-size:12px;color:#B0B2B7}",
      ".nook-pwa-banner button{border:0;border-radius:8px;padding:9px 14px;font:inherit;font-weight:700;cursor:pointer;min-height:44px}",
      ".nook-pwa-banner .nook-pwa-install{background:linear-gradient(135deg,#FF641F,#F45116);color:#fff}",
      ".nook-pwa-banner .nook-pwa-dismiss{background:transparent;color:#fff;border:1px solid #92929A}",
      ".nook-pwa-banner button:focus-visible{outline:2px solid #fff;outline-offset:2px}",
      "@media (min-width:640px){.nook-pwa-banner{left:auto;right:16px;bottom:calc(16px + env(safe-area-inset-bottom, 0px));max-width:420px}}",
      "@media (prefers-reduced-motion:reduce){.nook-pwa-banner{transition:none}}",
    ].join("\n");
    document.head.appendChild(style);
  }

  function hideBanner() {
    document.getElementById("nook-pwa-banner")?.remove();
  }

  let deferredPrompt = null;

  function showBanner() {
    if (dismissedRecently() || document.getElementById("nook-pwa-banner")) return;
    ensureStyle();
    const banner = document.createElement("div");
    banner.id = "nook-pwa-banner";
    banner.className = "nook-pwa-banner";
    banner.setAttribute("role", "dialog");
    /* F100 Loop 29 W1: aria-label is screen-reader copy — this is a
       classic script (no module imports), so read the stored language
       directly instead of importing the dictionary. */
    banner.setAttribute(
      "aria-label",
      (() => {
        try {
          return localStorage.getItem("nook-market-store-language") === "bn"
            ? "নুক মার্কেট ইনস্টল করুন"
            : "Install Nook Market";
        } catch {
          return "Install Nook Market";
        }
      })(),
    );
    /* F100 Loop 30 W1: the visible text is shopper copy too — the
       Loop 29 fix covered only the aria-label. Same pattern as the
       aria-label above: classic script, no module imports, so read
       the stored language directly. */
    const isBn = (() => {
      try {
        return localStorage.getItem("nook-market-store-language") === "bn";
      } catch {
        return false;
      }
    })();
    banner.innerHTML = isBn
      ? "<p><strong>নুক মার্কেট ইনস্টল করুন</strong>" +
        "<span class=\"nook-pwa-note\">দ্রুত ব্যবহারের জন্য এই সাইটটি আপনার হোম স্ক্রিনে যোগ করুন। কোনো অ্যাপ-স্টোর ডাউনলোড নয় — এটি আপনার ব্রাউজার থেকেই ইনস্টল হয়।</span></p>" +
        "<button type=\"button\" class=\"nook-pwa-install\">ইনস্টল করুন</button>" +
        "<button type=\"button\" class=\"nook-pwa-dismiss\">বন্ধ করুন</button>"
      : "<p><strong>Install Nook Market</strong>" +
        "<span class=\"nook-pwa-note\">Add this site to your home screen for faster access. No app-store download — it installs from your browser.</span></p>" +
        "<button type=\"button\" class=\"nook-pwa-install\">Install</button>" +
        "<button type=\"button\" class=\"nook-pwa-dismiss\">Dismiss</button>";
    banner.querySelector(".nook-pwa-install").addEventListener("click", async () => {
      if (!deferredPrompt) {
        hideBanner();
        return;
      }
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      hideBanner();
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch {
        /* Prompt unavailable after all; the banner is already gone. */
      }
    });
    banner.querySelector(".nook-pwa-dismiss").addEventListener("click", dismiss);
    document.body.appendChild(banner);
  }

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault(); // Defer: show our own banner instead of the browser's.
    deferredPrompt = event;
    showBanner();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    hideBanner();
  });

  if ("serviceWorker" in navigator) {
    // Account-fix 2026-12-09: Cloudflare serves /sw.js with
    // max-age=14400 despite origin no-cache, so a plain register()
    // can keep an old worker (and its stale shell) for hours.
    // server.mjs loads this file from a versioned URL
    // (/market-assets/nook-v85/pwa.js?v=nook-v85); reuse that version
    // for the worker script URL so each CACHE_VERSION bump is a new
    // script URL the CF/browser caches have never seen, bypass the
    // HTTP cache for update checks, and force an update check now.
    const version = (() => {
      try {
        const src = new URL(document.currentScript.src);
        return (
          src.searchParams.get("v") ||
          (src.pathname.match(/\/(nook-v\d+)\//) || [])[1] ||
          ""
        );
      } catch {
        return "";
      }
    })();
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloading = false;
    // L48 FE-2 (E8 P3-12): the per-load `reloading` guard re-arms on
    // the reloaded page, which re-registers its own versioned worker
    // URL — when two versions flip-flop (update sim: register
    // ?v=nook-v999sim, reload, page re-registers ?v=nook-v119) the
    // second activation fired a second controllerchange reload
    // (navs 2/1/2). A sessionStorage timestamp survives the reload
    // and suppresses any further update-reload for 60s, so one
    // update = exactly one reload. It is deliberately NOT keyed by
    // version (the ping-pong's two activations carry different
    // versions) and NOT permanent: sessionStorage is per-tab-session,
    // so a genuine update in a new session reloads once again, and
    // one later in the same session reloads once the window passes.
    const RELOAD_GUARD_KEY = "nook-sw-update-reload-at";
    const RELOAD_GUARD_MS = 60 * 1000;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      // A NEW worker took over a page an old one controlled: reload
      // once so the page runs the new shell, not a mix. First-ever
      // install (no previous controller) must not reload (and must
      // not stamp the guard, or the first real update is suppressed).
      if (!hadController || reloading) return;
      try {
        const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY));
        if (last && Date.now() - last < RELOAD_GUARD_MS) return;
        sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
      } catch {
        /* Storage unavailable: the per-load guard still applies. */
      }
      reloading = true;
      window.location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker
        .register(version ? `/sw.js?v=${version}` : "/sw.js", {
          updateViaCache: "none",
        })
        .then((registration) => {
          const nudge = (worker) => {
            if (worker) worker.postMessage({ type: "SKIP_WAITING" });
          };
          nudge(registration.waiting);
          registration.addEventListener("updatefound", () => {
            const installing = registration.installing;
            if (!installing) return;
            installing.addEventListener("statechange", () => {
              if (installing.state === "installed") nudge(installing);
            });
          });
          return registration.update();
        })
        .catch(() => {
          /* Offline-first is a bonus; the site works without the worker. */
        });
    });
  }
})();
