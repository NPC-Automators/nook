/* Nook Market keyboard shortcuts (PK-X1).
 *
 * Owned here:
 *  - `/` focuses the header search box (#search).
 *  - `?` opens the keyboard-shortcuts list.
 *  - `Esc` closes the open search-image panel, the topmost open <dialog>,
 *    or leaves the search box when it is focused.
 *
 * NOT owned here (do not re-bind — storefront.js already handles them):
 *  - `Alt+/` focuses search and `Shift+Alt+C` opens the cart.
 *  - `Esc` closing the mega menu, the More menu, the account menu and the
 *    search-suggestion list, and `Esc` on the suggestion input itself.
 *  - Arrow-key navigation inside search suggestions.
 * This file's Esc handler therefore only touches the image panel, dialogs
 * and search focus — targets no other handler closes — so a single Esc
 * press never fires two closers on the same thing.
 *
 * Shortcuts are ignored while typing in an input, textarea, select or
 * contenteditable element, and while Ctrl/Cmd is held (so browser
 * shortcuts keep working).
 */
(function () {
  if (window.__nookShortcutsInstalled) return;
  window.__nookShortcutsInstalled = true;

  /* Loop 24 F3: Bangla strings for the shortcuts dialog + hint button.
     Classic script (no imports), so it carries its own tiny map and
     reads the same localStorage language key as store-language.js. */
  const BN_SHORTCUTS = {
    "Keyboard shortcuts": "কীবোর্ড শর্টকাট",
    "Focus the search box": "সার্চ বক্সে ফোকাস করুন",
    "Open the cart": "কার্ট খুলুন",
    "Open this list": "এই তালিকা খুলুন",
    "Close the open dialog, panel or menu": "খোলা ডায়ালগ, প্যানেল বা মেনু বন্ধ করুন",
    "Move through search suggestions": "সার্চ পরামর্শগুলোতে ঘুরুন",
    Close: "বন্ধ করুন",
  };
  const isBn = () => {
    try { return localStorage.getItem("nook-market-store-language") === "bn"; } catch { return false; }
  };
  const L = (en) => (isBn() ? BN_SHORTCUTS[en] ?? en : en);

  function isTyping(target) {
    if (!target || target === document.body) return false;
    if (target.isContentEditable) return true;
    return target.matches ? target.matches("input, textarea, select") : false;
  }

  function searchBox() {
    return document.querySelector("#search");
  }

  function openShortcutsDialog() {
    const dialog = document.getElementById("nook-shortcuts-dialog");
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
  }

  function closeTopmostDialog() {
    const open = [...document.querySelectorAll("dialog[open]")];
    const topmost = open[open.length - 1];
    if (!topmost) return false;
    try {
      topmost.close();
    } catch {
      /* Already closed between the check and the call. */
    }
    return true;
  }

  function closeImagePanel() {
    const panel = document.querySelector("#search-image-panel");
    if (!panel || panel.hidden) return false;
    panel.hidden = true;
    return true;
  }

  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey) return;

    if (event.key === "Escape") {
      if (closeImagePanel()) return;
      if (closeTopmostDialog()) return;
      if (document.activeElement === searchBox()) searchBox().blur();
      return;
    }

    if (isTyping(event.target)) return;

    if (event.key === "/" && !event.altKey && !event.shiftKey) {
      const box = searchBox();
      if (!box) return;
      event.preventDefault();
      box.focus();
      return;
    }

    if (event.key === "?") {
      event.preventDefault();
      openShortcutsDialog();
    }
  });

  /* "Keyboard shortcuts" hint element: a small footer button that opens
     the same list. Injected here so no existing file has to change; the
     coordinator only adds the <script> tag. */
  function injectHint() {
    if (document.getElementById("nook-shortcuts-hint")) return;

    const dialog = document.createElement("dialog");
    dialog.id = "nook-shortcuts-dialog";
    dialog.setAttribute("aria-labelledby", "nook-shortcuts-title");
    dialog.innerHTML =
      "<h2 id=\"nook-shortcuts-title\">" + L("Keyboard shortcuts") + "</h2>" +
      "<table>" +
      "<tbody>" +
      "<tr><td><kbd>/</kbd></td><td>" + L("Focus the search box") + "</td></tr>" +
      "<tr><td><kbd>Alt</kbd> + <kbd>/</kbd></td><td>" + L("Focus the search box") + "</td></tr>" +
      "<tr><td><kbd>Shift</kbd> + <kbd>Alt</kbd> + <kbd>C</kbd></td><td>" + L("Open the cart") + "</td></tr>" +
      "<tr><td><kbd>?</kbd></td><td>" + L("Open this list") + "</td></tr>" +
      "<tr><td><kbd>Esc</kbd></td><td>" + L("Close the open dialog, panel or menu") + "</td></tr>" +
      "<tr><td><kbd>&uarr;</kbd> <kbd>&darr;</kbd> then <kbd>Enter</kbd></td><td>" + L("Move through search suggestions") + "</td></tr>" +
      "</tbody></table>" +
      "<form method=\"dialog\"><button type=\"submit\">" + L("Close") + "</button></form>";
    dialog.style.cssText = "max-width:min(92vw,420px);border:1px solid #EAEAEA;border-radius:12px;padding:20px;font:15px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;color:#19191F";
    dialog.querySelector("h2").style.cssText = "margin:0 0 8px;font-size:19px";
    dialog.querySelector("table").style.cssText = "width:100%;border-collapse:collapse";
    dialog.querySelectorAll("td").forEach((cell) => {
      cell.style.cssText = "padding:6px 8px 6px 0;vertical-align:top";
    });
    dialog.querySelectorAll("kbd").forEach((key) => {
      key.style.cssText = "background:#F8F8F9;border:1px solid #EAEAEA;border-bottom-width:2px;border-radius:4px;padding:1px 6px;font:inherit;font-size:13px;white-space:nowrap";
    });
    dialog.querySelector("button").style.cssText = "margin-top:12px;border:0;border-radius:8px;background:linear-gradient(135deg,#FF641F,#F45116);color:#fff;padding:9px 16px;font:inherit;font-weight:700;cursor:pointer;min-height:44px";
    document.body.appendChild(dialog);

    const hint = document.createElement("button");
    hint.id = "nook-shortcuts-hint";
    hint.type = "button";
    hint.textContent = L("Keyboard shortcuts");
    hint.setAttribute("aria-haspopup", "dialog");
    hint.addEventListener("click", openShortcutsDialog);
    hint.style.cssText = "background:none;border:0;padding:4px 8px;font:inherit;font-size:14px;color:#66666F;text-decoration:underline;cursor:pointer;min-height:44px";

    const legalBar = document.querySelector(".footer-legal");
    if (legalBar) {
      legalBar.appendChild(hint);
      return;
    }
    const footer = document.querySelector("footer");
    if (footer) {
      footer.appendChild(hint);
      return;
    }
    hint.style.cssText += ";position:fixed;left:12px;bottom:12px;background:#fff;border:1px solid #EAEAEA;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.15);text-decoration:none";
    document.body.appendChild(hint);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectHint, { once: true });
  } else {
    injectHint();
  }
})();
