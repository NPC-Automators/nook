import { departments } from "./taxonomy.js";
import { esc, home, read, write, url, productImage, cash, superDealBadge, normalizeApiProduct, normalizeApiStore } from "./suite-data.js";
import { ratingFor, salesFor, fetchSubResultCounts, fetchBrands } from "./discovery.js";
import { fetchSearchSuggestions, fetchCatalogPage, getApi, noteApiError } from "./catalog.js";
import { label, t, storeLanguage, updateLanguage, departmentLabel, displayNumber } from "./store-language.js";
import { icons } from "./icons.js";

/* Filled/empty stars by rounded rating (same helper as suite.js). */
const stars = (rating) =>
  "★".repeat(Math.round(rating)) + "☆".repeat(Math.max(0, 5 - Math.round(rating)));

/* Original camera glyph (inline SVG, not the icon font) for the
   search-by-image button. */
const cameraSvg = `<svg viewBox="0 0 256 256" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M208 56h-24l-16-24a8 8 0 0 0-6.6-3.5H94.6A8 8 0 0 0 88 32L72 56H48a16 16 0 0 0-16 16v128a16 16 0 0 0 16 16h160a16 16 0 0 0 16-16V72a16 16 0 0 0-16-16ZM128 176a48 48 0 1 1 48-48 48 48 0 0 1-48 48Zm0-80a32 32 0 1 0 32 32 32 32 0 0 0-32-32Z"/></svg>`;

const icon = (name) => `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
export const deliveryCities = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Other district"];
export const deliveryCity = () => {
  const stored = read("delivery-city", deliveryCities[0]);
  return deliveryCities.includes(stored) ? stored : deliveryCities[0];
};

// AliExpress top-level order, measured live on aliexpress.com (27 Nov 2026).
// Nook departments are mapped onto it; "Motorcycles & Powersports" shares
// Nook's "Automotive & Motorcycle" department, so it adds no extra row.
// Nook departments with no AliExpress match follow in taxonomy order.
const aliExpressOrder = [
  "automotive", "appliances", "women", "men", "toys", "beauty", "home",
  "accessories", "phones", "furniture", "footwear", "tech", "tools",
  "sports", "pets", "hair", "office", "luggage", "baby", "grocery",
  "gift", "crafts", "business", "books",
];
export const orderedDepartments = [
  ...aliExpressOrder
    .map((id) => departments.find(([key]) => key === id))
    .filter(Boolean),
  ...departments.filter(([id]) => !aliExpressOrder.includes(id)),
];

// Small line icons for the mega-menu rows (existing Phosphor set in icons.js).
const deptIcons = {
  automotive: "lightning", appliances: "house", women: "dress",
  men: "t-shirt", toys: "sparkle", beauty: "heart", home: "storefront",
  accessories: "handbag", phones: "devices", furniture: "house",
  footwear: "sneaker", tech: "lightning", tools: "plus",
  sports: "squares-four", pets: "heart", hair: "sparkle", office: "list",
  luggage: "package", baby: "heart", grocery: "package", gift: "sparkle",
  crafts: "plus", business: "storefront", books: "list", girls: "dress",
  boys: "t-shirt", computers: "devices", lighting: "lightning",
  health: "heart", garden: "house", kindle: "devices", music: "sparkle",
  movies: "devices", prime: "devices", gaming: "lightning",
  software: "list", collectibles: "sparkle", security: "squares-four",
  weddings: "dress", fabric: "squares-four", digital: "devices",
  "food-service": "package", equipment: "squares-four",
  renewable: "lightning", "wholesale-packaging": "package",
  industrial: "squares-four",
};
const deptIcon = (id) => deptIcons[id] ?? "squares-four";

let megaOpen = false;
let headerContainer = null;

const nav = [
  ["Today’s Deals", "/?department=deals#catalogue"],
  ["Best Sellers", "/?feed=best#catalogue"],
  ["New Arrivals", "/?feed=new#catalogue"],
  ["Global Shopping", url("global")],
  ["Wholesale", url("wholesale")],
  ["Suppliers", url("suppliers")],
  ["Request a Quote", url("rfq")],
  ["Samples", url("samples")],
  ["Trade Services", url("trade")],
  ["Buyer Protection", url("protection")],
  ["Customer Service", url("help")],
  ["Compare", url("compare")],
  ["Sell on Nook", url("seller")],
];

export function storefrontHeader(container, { count = 0, home = false, department = "all" } = {}) {
  container.classList.add("market-header");
  document.documentElement.lang = storeLanguage();
  container.innerHTML = `
    <div class="market-header-main">
      <a href="/" class="market-logo" aria-label="Nook Market home">nook<span>.</span></a>
      <button type="button" class="market-header-action market-delivery" data-header="delivery">
        ${icon("package")}<span><small>${label("Deliver to")}</small><strong data-delivery-label>${esc(label(deliveryCity()))}</strong></span>
      </button>
      <form id="search-form" class="market-search" action="/" role="search">
        <label class="sr-only" for="search-department">${label("Search department")}</label>
        <select id="search-department" name="department">
          <option value="all">${label("All")}</option>
          <option value="deals" ${department === "deals" ? "selected" : ""}>Today's deals</option>
          ${departments.map(([key, name], index) => `<option value="${key}" ${key === department ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`).join("")}
        </select>
        <label class="sr-only" for="search">${label("Search products")}</label>
        <input id="search" type="search" name="q" placeholder="${label("Search Nook")}" maxlength="140" autocomplete="off">
        <button type="button" class="search-image" data-header="image-search" aria-label="${t("Search by image", "ছবি দিয়ে খুঁজুন")}">${cameraSvg}</button>
        <button type="submit" aria-label="${label("Search")}">${icon("magnifying-glass")}</button>
        <div class="search-suggest" id="search-suggest" hidden></div>
      </form>
      <button class="market-header-action market-language" type="button" data-header="language" aria-label="${t("Change language and currency", "ভাষা ও মুদ্রা বদলান")}"><span class="flag-bd" aria-hidden="true"></span><span><small>${t("Ship to BD · BDT", "ডেলিভারি BD · BDT")}</small><strong>${t("EN · BDT", "বাংলা · BDT")}</strong></span></button>
      <div class="market-account-wrap">
        <button type="button" class="market-header-action market-account" data-header="account" aria-haspopup="true" aria-expanded="false"><span><small>${label("Your account")}</small><strong>${label("Account & Lists")}</strong></span></button>
        <div class="account-menu" hidden>
          <a href="${url("orders")}">${label("My Orders")}</a>
          <a href="${url("account", { tab: "coins" })}">${label("My Coins")}</a>
          <a href="${url("account", { tab: "saved" })}">${label("Wish List")}</a>
          <a href="${url("account", { tab: "coupons" })}">${label("My Coupons")}</a>
          <a href="${url("account", { tab: "messages" })}">${label("Messages")}</a>
          <a href="${url("account", { tab: "payment" })}">${label("Payment")}</a>
          <a href="${url("account", { tab: "profile" })}">${label("Profile")}</a>
          <a href="${url("seller")}">${label("Seller Log In")}</a>
          <a href="${url("orders", { tab: "returns" })}">${label("Return & refund")}</a>
          <a href="${url("help")}">${label("Help")}</a>
          <a href="${url("orders", { tab: "returns" })}">${label("Disputes")}</a>
        </div>
      </div>
      <a class="market-header-action market-orders" href="${url("orders")}"><span><small>${label("Returns")}</small><strong>${label("& Orders")}</strong></span></a>
      ${home
        ? `<button type="button" class="market-header-action market-cart" id="cart-button" data-panel="cart" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b id="cart-count" aria-hidden="true">${displayNumber(count)}</b></button>`
        : `<a class="market-header-action market-cart" href="${url("cart")}" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b aria-hidden="true">${displayNumber(count)}</b></a>`}
    </div>
    <nav class="market-nav" aria-label="${label("Marketplace sections")}">
      <button type="button" class="all-categories-btn" data-header="categories" aria-haspopup="true" aria-expanded="${megaOpen}" aria-controls="mega-menu">${icon("list")}<span>${label("All Categories")}</span></button>
      <a class="nav-superdeals" href="/?department=deals#catalogue">SuperDeals</a>
      <a href="${url("wholesale")}" class="nav-overflowable">${label("Nook Business")}</a>
      ${["women", "men", "tech", "home", "beauty"].map((id) => {
        const index = departments.findIndex(([key]) => key === id);
        return `<a class="nav-overflowable" href="/?department=${id}#catalogue">${esc(departmentLabel(departments[index][1], index))}</a>`;
      }).join("")}
      <button type="button" class="nav-more" data-header="more" aria-haspopup="true" aria-expanded="false">More <span class="nav-caret">${icon("arrow-right")}</span></button>
      <a href="${url("seller")}" class="market-sell">${label("Sell on Nook")}</a>
      <div class="nav-more-menu" hidden><div class="nav-overflow-items"></div>${nav.filter(([text]) => !["Today’s Deals", "Wholesale", "Sell on Nook"].includes(text)).map(([text, path]) => `<a href="${path}">${label(text)}</a>`).join("")}</div>
    </nav>`;
}

export function bindStorefrontHeader(container, onDelivery) {
  headerContainer = container;
  const drawer = document.createElement("dialog");
  drawer.className = "market-drawer delivery-dialog";
  drawer.setAttribute("aria-labelledby", "market-drawer-title");
  document.body.append(drawer);
  const menu = document.createElement("div");
  menu.className = "mega-menu";
  menu.id = "mega-menu";
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label("All categories"));
  document.body.append(menu);
  buildMegaMenu(menu);
  container.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-header]");
    if (!trigger) return;
    const kind = trigger.dataset.header;
    if (kind === "categories") {
      closeMoreMenu(container);
      toggleMegaMenu(menu, event.detail === 0);
      return;
    }
    if (kind === "more") {
      toggleMoreMenu(container, trigger);
      return;
    }
    if (kind === "account") {
      closeMoreMenu(container);
      toggleAccountMenu(container, trigger);
      return;
    }
    if (kind === "image-search") {
      imageInput.click();
      return;
    }
    const isDelivery = kind === "delivery";
    const isLanguage = kind === "language";
    drawer.innerHTML = `
      <header class="market-drawer-title">
        <h2 id="market-drawer-title">${isLanguage ? t("Language", "ভাষা") : label("Delivery location")}</h2>
        <form method="dialog"><button type="submit" aria-label="${label("Close")}">${icon("x")}</button></form>
      </header>
      ${isLanguage
        ? `<form class="market-destination market-localization"><label>${t("Shopping language", "কেনাকাটার ভাষা")}<select name="language"><option value="en">English</option><option value="bn" ${storeLanguage() === "bn" ? "selected" : ""}>বাংলা</option></select></label><p class="panel-note">${t("Ship to: Bangladesh", "ডেলিভারি: বাংলাদেশ")} · ${t("Currency: BDT (৳) — prices are shown in taka only in this demo; no conversion.", "মুদ্রা: BDT (৳) — এই ডেমোতে দাম শুধু টাকায় দেখানো হয়; কোনো রূপান্তর নেই।")}</p><button class="solid">${t("Save language", "ভাষা সংরক্ষণ করুন")}</button></form>`
        : `<form class="market-destination"><label>${label("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${label(city)}</option>`).join("")}</select></label><button class="solid">${label("Save location")}</button></form>`}`;
    drawer.showModal();
  });
  drawer.addEventListener("click", (event) => {
    if (event.target === drawer) {
      const { left, top, right, bottom } = drawer.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) drawer.close();
    }
  });
  drawer.addEventListener("submit", (event) => {
    if (!event.target.matches(".market-destination")) return;
    event.preventDefault();
    const fields = new FormData(event.target);
    if (event.target.matches(".market-localization")) {
      updateLanguage(fields.get("language"));
      location.reload();
      return;
    }
    const city = fields.get("city");
    if (!deliveryCities.includes(city)) return;
    write("delivery-city", city);
    container.querySelector("[data-delivery-label]").textContent = label(city);
    onDelivery?.(city);
    drawer.close();
  });
  /* Search by image (demo): no image recognition exists — the file name's
     words are used as a keyword search, and the choice is stated in the
     search box. Camera-style filenames (IMG_20261128, DSC_0042) carry no
     meaningful words, so those are announced instead of running a silent
     0-result search. */
  const imageInput = document.createElement("input");
  imageInput.type = "file";
  imageInput.accept = "image/*";
  imageInput.hidden = true;
  imageInput.setAttribute("aria-hidden", "true");
  document.body.append(imageInput);
  /* One-line note under the search box (role=status so it is announced).
     Shown immediately when a filename yields no keywords, and after the
     next page load (via sessionStorage) when filename keywords were used. */
  const imageNote = document.createElement("p");
  imageNote.className = "search-image-note";
  imageNote.setAttribute("role", "status");
  imageNote.hidden = true;
  container.querySelector("#search-form")?.after(imageNote);
  const showImageNote = (text) => {
    imageNote.textContent = text;
    imageNote.hidden = false;
  };
  try {
    const pending = sessionStorage.getItem("nook-image-search-note");
    if (pending) {
      sessionStorage.removeItem("nook-image-search-note");
      showImageNote(pending);
    }
  } catch {}
  const GENERIC_IMAGE_WORDS = new Set(["img", "dsc", "pxl", "image", "photo", "screenshot", "pic", "jpeg", "jpg", "whatsapp"]);
  imageInput.addEventListener("change", () => {
    const file = imageInput.files?.[0];
    if (!file) return;
    const words = file.name
      .replace(/\.[^.]+$/, "")
      .split(/[^a-zA-Z0-9]+/)
      .filter((word) => word.length > 2)
      .filter((word) => /[a-zA-Z]/.test(word) && !GENERIC_IMAGE_WORDS.has(word.toLowerCase()))
      .slice(0, 3);
    const search = container.querySelector("#search");
    if (search && words.length) {
      search.value = words.join(" ");
      try {
        sessionStorage.setItem(
          "nook-image-search-note",
          `Image search matched filename keywords only (“${words.join(" ")}”) — no image recognition.`,
        );
      } catch {}
      search.closest("form")?.requestSubmit();
    } else if (search) {
      /* Filename had no usable words — say so instead of submitting a
         silent 0-result search. */
      showImageNote("Couldn't guess keywords from that filename — try typing instead.");
      search.focus();
    }
    imageInput.value = "";
  });
  /* Search suggestions dropdown: product names, brands, departments.
     Keyboard: ArrowUp/ArrowDown move a roving highlight, Enter picks the
     highlighted suggestion, Escape closes. The listbox/option roles and
     aria-expanded / aria-activedescendant keep screen readers in sync. */
  const searchInput = container.querySelector("#search");
  const suggestBox = container.querySelector("#search-suggest");
  let suggestActive = -1;
  const suggestOptions = () => suggestBox ? [...suggestBox.querySelectorAll("[data-suggest],[data-suggest-brand],[data-suggest-dept]")] : [];
  const closeSuggest = () => {
    if (suggestBox) suggestBox.hidden = true;
    suggestActive = -1;
    searchInput?.removeAttribute("aria-activedescendant");
    searchInput?.setAttribute("aria-expanded", "false");
  };
  const highlightSuggest = (index) => {
    const options = suggestOptions();
    if (!options.length) return;
    suggestActive = (index + options.length) % options.length;
    options.forEach((option, i) => {
      const on = i === suggestActive;
      option.setAttribute("aria-selected", String(on));
      option.classList.toggle("active", on);
      if (on) searchInput?.setAttribute("aria-activedescendant", option.id);
    });
  };
  /* Suggest click must win over input blur: without this, the 150 ms
     blur timer can hide the dropdown before the click dispatches and the
     suggestion is lost. mousedown preventDefault keeps focus on the input. */
  if (suggestBox) {
    suggestBox.addEventListener("mousedown", (event) => event.preventDefault());
    suggestBox.setAttribute("role", "listbox");
    suggestBox.setAttribute("aria-label", label("Search suggestions"));
  }
  if (searchInput && suggestBox) {
    searchInput.setAttribute("role", "combobox");
    searchInput.setAttribute("aria-controls", "search-suggest");
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.setAttribute("aria-autocomplete", "list");
    /* Search suggestions — API-only for product/brand hits (GET
       /search/suggestions + GET /products?q= for names with prices).
       Department rows come from the local taxonomy (navigation, not
       product data). No local product fallback: an unreachable API
       means no product/brand suggestions, and the box simply stays
       closed when nothing matches. Debounced; stale responses are
       ignored. */
    const deptIdForSub = (sub) => {
      const hit = departments.find(([, , children]) =>
        children
          .split("|")
          .some((child) => child.toLowerCase() === String(sub).toLowerCase()),
      );
      return hit?.[0] ?? "";
    };
    const renderSuggest = (nameHits, brandHits, deptIds) => {
      if (!nameHits.length && !brandHits.length && !deptIds.length) {
        closeSuggest();
        return;
      }
      suggestBox.innerHTML =
        nameHits.map((item, i) => `<button type="button" role="option" id="suggest-opt-${i}" aria-selected="false" data-suggest="${esc(item.name)}">${icon("magnifying-glass")}<span>${esc(item.name)}</span><small>${cash(item.price)}</small></button>`).join("") +
        brandHits.map((brand, i) => `<button type="button" role="option" id="suggest-opt-${nameHits.length + i}" aria-selected="false" data-suggest-brand="${esc(brand)}">${icon("storefront")}<span>Brand: ${esc(brand)}</span></button>`).join("") +
        deptIds.map((id, i) => {
          const index = departments.findIndex(([key]) => key === id);
          if (index < 0) return "";
          return `<button type="button" role="option" id="suggest-opt-${nameHits.length + brandHits.length + i}" aria-selected="false" data-suggest-dept="${id}">${icon("squares-four")}<span>${esc(departmentLabel(departments[index][1], index))}</span></button>`;
        }).join("");
      suggestBox.hidden = false;
      suggestActive = -1;
      searchInput.setAttribute("aria-expanded", "true");
      searchInput.removeAttribute("aria-activedescendant");
    };
    let suggestSeq = 0;
    let suggestTimer = 0;
    searchInput.addEventListener("input", () => {
      const q = searchInput.value.trim();
      if (q.length < 2) { closeSuggest(); return; }
      clearTimeout(suggestTimer);
      const seq = ++suggestSeq;
      suggestTimer = setTimeout(async () => {
        const query = q.toLowerCase();
        const deptIds = departments
          .filter(([, name]) => name.toLowerCase().includes(query))
          .map(([id]) => id)
          .slice(0, 2);
        const [sug, page] = await Promise.all([
          fetchSearchSuggestions(query),
          fetchCatalogPage({ q: query, per_page: 5, sort: "best_match" }),
        ]);
        if (seq !== suggestSeq) return;
        const nameHits = (page?.items ?? []).slice(0, 5);
        const brandHits = (sug?.items ?? [])
          .filter((s) => s.type === "brand")
          .map((s) => s.text)
          .slice(0, 2);
        const subDepts = (sug?.items ?? [])
          .filter((s) => s.type === "subcategory")
          .map((s) => deptIdForSub(s.text))
          .filter(Boolean);
        renderSuggest(
          nameHits,
          brandHits,
          [...new Set([...deptIds, ...subDepts])].slice(0, 2),
        );
      }, 150);
    });
    suggestBox.addEventListener("click", (event) => {
      const hit = event.target.closest("[data-suggest],[data-suggest-brand],[data-suggest-dept]");
      if (!hit) return;
      if (hit.dataset.suggest) {
        /* A product suggestion is catalogue-wide, but the submit reads the
           header department select — reset it to "all" so the pick never
           lands on a 0-result page. */
        searchInput.value = hit.dataset.suggest;
        const dept = container.querySelector("#search-department");
        if (dept) dept.value = "all";
        searchInput.closest("form")?.requestSubmit();
      } else if (hit.dataset.suggestBrand) {
        location.href = `/?brand=${encodeURIComponent(hit.dataset.suggestBrand)}#catalogue`;
      } else {
        location.href = `/?department=${hit.dataset.suggestDept}#catalogue`;
      }
    });
    searchInput.addEventListener("blur", () => setTimeout(closeSuggest, 150));
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { closeSuggest(); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (suggestBox.hidden) return;
        event.preventDefault();
        highlightSuggest(suggestActive + (event.key === "ArrowDown" ? 1 : -1));
        return;
      }
      if (event.key === "Enter" && suggestActive >= 0 && !suggestBox.hidden) {
        event.preventDefault();
        suggestOptions()[suggestActive]?.click();
      }
    });
  }
  /* Category-strip overflow: links that do not fit move into the More menu. */
  const overflowables = [...container.querySelectorAll(".nav-overflowable")];
  const layoutNavOverflow = () => {
    const navEl = container.querySelector(".market-nav");
    const moreBtn = container.querySelector(".nav-more");
    const overflowBox = container.querySelector(".nav-overflow-items");
    if (!navEl || !moreBtn || !overflowBox) return;
    for (const link of overflowables)
      if (link.parentElement === overflowBox) navEl.insertBefore(link, moreBtn);
    let guard = 0;
    while (
      navEl.scrollWidth > navEl.clientWidth + 1 &&
      overflowables.some((link) => link.parentElement === navEl) &&
      guard++ < 12
    ) {
      const visible = overflowables.filter((link) => link.parentElement === navEl);
      overflowBox.prepend(visible[visible.length - 1]);
    }
  };
  layoutNavOverflow();
  /* Font loading changes label widths after first paint; re-run the
     overflow pass once fonts settle so links land in the right place. */
  if (document.fonts?.ready) document.fonts.ready.then(layoutNavOverflow);
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".market-account-wrap")) closeAccountMenu(container);
    /* The More menu previously stayed open on any outside click (only
       Categories/Account/Escape closed it). */
    if (!event.target.closest(".nav-more-menu") && !event.target.closest(".nav-more")) closeMoreMenu(container);
  });
  document.addEventListener("click", (event) => {
    if (!megaOpen) return;
    if (event.target.closest("#mega-menu") || event.target.closest(".all-categories-btn")) return;
    closeMegaMenu(menu);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (megaOpen) closeMegaMenu(menu, true);
    closeMoreMenu(container);
    closeAccountMenu(container);
  });
  addEventListener("resize", () => {
    if (megaOpen) positionMegaMenu(menu);
    layoutNavOverflow();
  });
  addEventListener("scroll", () => {
    if (!megaOpen) return;
    const nav = container.querySelector(".market-nav");
    if (nav && nav.getBoundingClientRect().bottom < 0) closeMegaMenu(menu);
    else positionMegaMenu(menu);
  }, { passive: true });
}

/* AliExpress-style mega menu: the "All Categories" pill in the second header
   row toggles a large white panel below the header. Its left column (284px,
   scrollable) lists Nook's departments in AliExpress order; the right area
   shows the active department's subcategories (real data from taxonomy.js).
   Hovering or focusing a row switches the flyout; Escape or an outside click
   closes the panel. */
function buildMegaMenu(menu) {
  menu.innerHTML = `
    <div class="mega-list-wrap">
      <ul class="mega-list">
        ${orderedDepartments.map(([id, name]) => {
          const index = departments.findIndex(([key]) => key === id);
          return `<li><button type="button" class="mega-row" data-dept="${id}" aria-expanded="false">${icon(deptIcon(id))}<span class="mega-label">${esc(departmentLabel(name, index))}</span><span class="mega-chevron">${icon("arrow-right")}</span></button></li>`;
        }).join("")}
      </ul>
      <a class="mega-all" href="${url("categories")}"><strong>${label("Browse all departments")}</strong>${icon("arrow-right")}</a>
      <div class="mega-brands"><h4>${t("Shop by brand", "ব্র্যান্ড অনুযায়ী কিনুন")}</h4><div class="mega-brand-list"></div></div>
    </div>
    <div class="mega-flyout"></div>`;
  fillMegaBrands(menu);
  menu.addEventListener("pointerover", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) activateDept(menu, row.dataset.dept, row);
  });
  menu.addEventListener("focusin", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) activateDept(menu, row.dataset.dept, row);
  });
  menu.addEventListener("click", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) activateDept(menu, row.dataset.dept, row);
  });
  /* Arrow keys move between department rows (was mouse-only). */
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...menu.querySelectorAll(".mega-row")];
    const at = rows.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    const next = rows[(at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
    next.focus();
  });
}

/* ---- Storefront page (live AliExpress layout) ----
   Minimal black bar with the store name + white "Contact Now" pill; NO
   banner, NO followers/rating/Follow here (those live on the PDP store
   card — Phase 3C). Store search box + sorts (Best Match red/selected,
   Orders, New, Price), 6-column grid, pagination + "Go to Page" box.
   The Contact Now button reuses suite.js's data-do="message" handler, so
   dropping this HTML into suite.js storePage() wires it with no extra code.
   NOT yet wired: suite.js owns the store view — the Phase 3C owner calls
   storefrontPageHTML(store, items) from storePage() and bindStorefrontPage()
   for the sort/search/pagination interactions. */
const STORE_PAGE_SIZE = 30;
const storeSorts = [
  ["best", "Best Match"],
  ["orders", "Orders"],
  ["new", "New"],
  ["price", "Price"],
];
function sortStoreItems(items, sort) {
  const rows = [...items];
  if (sort === "orders") rows.sort((a, b) => salesFor(b) - salesFor(a));
  else if (sort === "new") rows.sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
  else if (sort === "price") rows.sort((a, b) => a.price - b.price);
  return rows;
}
export function storefrontPageHTML(store, items, state = {}) {
  const query = (state.query ?? "").toLowerCase();
  const sort = storeSorts.some(([key]) => key === state.sort) ? state.sort : "best";
  const filtered = sortStoreItems(
    items.filter((item) => !query || item.name.toLowerCase().includes(query)),
    sort,
  );
  const pages = Math.max(1, Math.ceil(filtered.length / STORE_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(state.page) || 1), pages);
  const rows = filtered.slice((page - 1) * STORE_PAGE_SIZE, page * STORE_PAGE_SIZE);
  return `<section class="store-bar"><h1>${esc(store.name)}</h1><button type="button" class="store-contact" data-do="message" data-value="${esc(store.id)}">Contact Now</button></section>
  <div class="store-controls">
    <label class="store-search"><span class="sr-only">Search this store</span><input type="search" data-store-search value="${esc(state.query ?? "")}" placeholder="Search in this store">${icon("magnifying-glass")}</label>
    <div class="store-sorts" role="group" aria-label="Sort store products">
      ${storeSorts.map(([key, name]) => `<button type="button" data-store-sort="${key}" aria-pressed="${sort === key}">${name}</button>`).join("")}
    </div>
    <p class="store-count">${filtered.length} product${filtered.length === 1 ? "" : "s"}</p>
  </div>
  ${rows.length
    ? `<div class="store-grid">${rows.map((item) => {
      const save = item.original > item.price ? item.original - item.price : 0;
      return `<article class="product-card">
        <div class="product-visual">
          <a class="product-photo" href="${url("product", { id: item.id })}">${productImage(item, item.name)}</a>
          ${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}
          ${item.choice ? `<span class="choice-badge store-choice" style="${item.discount ? "" : "top:7px"}">Choice</span>` : ""}
        </div>
        <div class="product-info">
          <h3><a class="product-title" href="${url("product", { id: item.id })}">${esc(item.name)}</a></h3>
          ${superDealBadge(item)}
          <p class="listing-rating"><span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingFor(item).toFixed(1)} · ${salesFor(item)} sold</p>
          <div class="product-bottom"><span class="money sale">${cash(item.price)}</span>${item.discount ? `<s class="old-price">${cash(item.original)}</s>` : ""}</div>
          ${save ? `<p class="save-line">Save ${cash(save)}${item.coupon ? ` · ${item.coupon.percent ? item.coupon.percent + "% off" : "Save " + cash(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}</p>` : ""}
          ${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}
          ${item.freeShipping ? `<p class="ship-note">Free shipping</p>` : ""}
        </div>
      </article>`;
    }).join("")}</div>`
    : `<p class="empty">No products match this store search.</p>`}
  <nav class="store-pages" aria-label="Store pages">
    ${page > 1 ? `<button type="button" data-store-page="${page - 1}">‹ Previous</button>` : ""}
    ${Array.from({ length: pages }, (_, i) => `<button type="button" data-store-page="${i + 1}" aria-current="${page === i + 1 ? "page" : "false"}">${i + 1}</button>`).join("")}
    ${page < pages ? `<button type="button" data-store-page="${page + 1}">Next ›</button>` : ""}
    <label class="store-goto">Go to Page <input type="number" min="1" max="${pages}" value="${page}" data-store-goto> <button type="button" data-store-goto-go>Go</button></label>
  </nav>`;
}
export function bindStorefrontPage(container, store, items) {
  let state = { query: "", sort: "best", page: 1 };
  const paint = () => { container.innerHTML = storefrontPageHTML(store, items, state); };
  container.addEventListener("click", (event) => {
    const sort = event.target.closest("[data-store-sort]");
    if (sort) { state = { ...state, sort: sort.dataset.storeSort, page: 1 }; paint(); return; }
    const pageBtn = event.target.closest("[data-store-page]");
    if (pageBtn) { state = { ...state, page: Number(pageBtn.dataset.storePage) }; paint(); return; }
    if (event.target.closest("[data-store-goto-go]")) {
      const input = container.querySelector("[data-store-goto]");
      state = { ...state, page: Number(input?.value) || 1 };
      paint();
    }
  });
  container.addEventListener("input", (event) => {
    if (!event.target.matches("[data-store-search]")) return;
    state = { ...state, query: event.target.value, page: 1 };
    paint();
    const input = container.querySelector("[data-store-search]");
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  });
  container.addEventListener("keydown", (event) => {
    if (event.target.matches("[data-store-goto]") && event.key === "Enter") {
      event.preventDefault();
      state = { ...state, page: Number(event.target.value) || 1 };
      paint();
    }
  });
  paint();
}

/* Top picks for a department, API-only: the API has no discount sort,
   so "best discount first" is applied client-side over the category
   page (cached 60 s per department). Empty API -> no picks. */
const topPicksCache = new Map();
async function fetchTopPicks(id) {
  const cached = topPicksCache.get(id);
  if (cached && Date.now() - cached.at < 60000) return cached.picks;
  const page = await fetchCatalogPage({
    category: id,
    per_page: 100,
    sort: "best_match",
  });
  const picks = [...(page.items ?? [])]
    .sort((a, b) => (b.discount || 0) - (a.discount || 0))
    .slice(0, 4);
  topPicksCache.set(id, { at: Date.now(), picks });
  return picks;
}

/* "Shop by brand" is API-only: brands come from the live catalogue
   (discovery.js fetchBrands). The section renders empty until the
   fetch lands — or stays empty when the catalogue has no brands yet. */
async function fillMegaBrands(menu) {
  const box = menu.querySelector(".mega-brand-list");
  if (!box) return;
  const list = await fetchBrands().catch(() => []);
  if (!list.length) return;
  box.innerHTML = list
    .slice(0, 12)
    .map(
      (brand) =>
        `<a href="/?brand=${encodeURIComponent(brand)}#catalogue">${esc(brand)}</a>`,
    )
    .join("");
}

async function renderFlyout(menu, id) {
  const index = departments.findIndex(([key]) => key === id);
  if (index < 0) return;
  const [, name, subs] = departments[index];
  const [{ counts }, picks] = await Promise.all([
    fetchSubResultCounts(),
    fetchTopPicks(id),
  ]);
  /* The user may have hovered another department while we fetched. */
  if (menu.dataset.active !== id) return;
  menu.querySelector(".mega-flyout").innerHTML = `
    <div class="mega-flyout-head">
      <h3>${esc(departmentLabel(name, index))}</h3>
      <a href="${home(id)}">${t("Shop all", "সব দেখুন")}${icon("arrow-right")}</a>
    </div>
    <div class="mega-flyout-links">
      ${subs.split("|").filter((child) => (counts.get(`${id}|${child}`) ?? 0) > 0).map((child) => `<a href="${home(id, child)}">${esc(child)}</a>`).join("")}
    </div>
    ${picks.length ? `<div class="mega-picks"><h4>${t("Top picks", "সেরা পছন্দ")}</h4><div class="mega-picks-grid">${picks.map((item) => `<a class="mega-pick" href="${url("product", { id: item.id })}"><span class="mega-pick-img">${productImage(item, item.name)}</span><span><span class="mega-pick-name">${esc(item.name)}</span><span class="mega-pick-price">${cash(item.price)}</span></span></a>`).join("")}</div></div>` : ""}`;
}

function activateDept(menu, id, row) {
  if (!id || menu.dataset.active === id) return;
  menu.dataset.active = id;
  renderFlyout(menu, id);
  menu.querySelectorAll(".mega-row").forEach((item) => {
    const on = item === row;
    item.classList.toggle("active", on);
    item.setAttribute("aria-expanded", String(on));
  });
}

function positionMegaMenu(menu) {
  if (!headerContainer) return;
  const nav = headerContainer.querySelector(".market-nav");
  const button = headerContainer.querySelector(".all-categories-btn");
  if (!nav || !button) return;
  const navRect = nav.getBoundingClientRect();
  const btnRect = button.getBoundingClientRect();
  const top = Math.max(0, Math.round(navRect.bottom) + 4);
  menu.style.top = `${top}px`;
  const left = Math.max(8, Math.round(btnRect.left));
  menu.style.left = `${left}px`;
  /* Clamp the right edge inside the viewport (button sits left today, but
     a scrolled/narrow nav could otherwise push the panel off-screen). */
  const overflow = left + menu.offsetWidth - innerWidth + 8;
  if (overflow > 0) menu.style.left = `${Math.max(8, left - overflow)}px`;
  menu.style.height = `${Math.max(280, Math.min(690, innerHeight - top - 12))}px`;
}

function syncCategoriesButton() {
  headerContainer
    ?.querySelector(".all-categories-btn")
    ?.setAttribute("aria-expanded", String(megaOpen));
}

function openMegaMenu(menu, keyboard = false) {
  megaOpen = true;
  menu.hidden = false;
  positionMegaMenu(menu);
  syncCategoriesButton();
  const firstRow = menu.querySelector(".mega-row");
  activateDept(menu, firstRow?.dataset.dept, firstRow);
  /* Only steal focus when opened from the keyboard (click detail === 0);
     a mouse click focusing the first row shows a stray focus ring. */
  if (keyboard) firstRow?.focus({ preventScroll: true });
}

function closeMegaMenu(menu, restoreFocus = false) {
  megaOpen = false;
  menu.hidden = true;
  menu.dataset.active = "";
  syncCategoriesButton();
  /* Escape close only: return focus to the button that opened the menu. */
  if (restoreFocus) headerContainer?.querySelector(".all-categories-btn")?.focus({ preventScroll: true });
}

function toggleMegaMenu(menu, keyboard = false) {
  if (megaOpen) closeMegaMenu(menu);
  else openMegaMenu(menu, keyboard);
}

function toggleMoreMenu(container, trigger) {
  const dropdown = container.querySelector(".nav-more-menu");
  if (!dropdown) return;
  const willOpen = dropdown.hidden;
  if (willOpen) {
    const rect = trigger.getBoundingClientRect();
    dropdown.style.top = `${Math.round(rect.bottom) + 4}px`;
    dropdown.style.left = `${Math.max(8, Math.min(Math.round(rect.left), innerWidth - 250))}px`;
  }
  dropdown.hidden = !willOpen;
  trigger.setAttribute("aria-expanded", String(willOpen));
}

function toggleAccountMenu(container, trigger) {
  const menu = container.querySelector(".account-menu");
  if (!menu) return;
  const willOpen = menu.hidden;
  menu.hidden = !willOpen;
  trigger.setAttribute("aria-expanded", String(willOpen));
}

function closeAccountMenu(container) {
  const menu = container.querySelector(".account-menu");
  if (menu) menu.hidden = true;
  container
    .querySelector(".market-account")
    ?.setAttribute("aria-expanded", "false");
}

function closeMoreMenu(container) {
  const dropdown = container.querySelector(".nav-more-menu");
  if (dropdown) dropdown.hidden = true;
  container
    .querySelector(".nav-more")
    ?.setAttribute("aria-expanded", "false");
}

/* ---- Stores (API-only, W2 rewire) ----
   No local fallback: the store registry is the API. fetchStoresList()
   is GET /stores (active stores + live product counts); 
   fetchStorePageData() is GET /stores/:id, paged at 100/page until the
   store's whole list is in — storefrontPageHTML() does its own
   client-side sort/filter/pagination and expects the whole list, not
   one page. On failure both return ok: false with an empty payload
   and the caller renders its empty state ("Supplier not found" /
   "No products match this store search."). */
export async function fetchStoresList() {
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, stores: [] };
  try {
    const page = await apiFn("/api/v1/stores?per_page=100", { auth: false });
    const items = Array.isArray(page) ? page : (page.items ?? []);
    return { source: "api", ok: true, stores: items.map(normalizeApiStore) };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, stores: [] };
  }
}
export async function fetchStorePageData(storeId) {
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, store: null, items: [] };
  try {
    let store = null;
    let items = [];
    let page = 1;
    let totalPages = 1;
    do {
      const detail = await apiFn(
        `/api/v1/stores/${encodeURIComponent(storeId)}?page=${page}&per_page=100`,
        { auth: false },
      );
      if (!store)
        store = {
          ...normalizeApiStore(detail),
          description: detail.description ?? "",
        };
      items.push(...(detail.products?.items ?? []).map(normalizeApiProduct));
      totalPages = detail.products?.total_pages ?? 1;
      page += 1;
    } while (page <= totalPages);
    return { source: "api", ok: true, store, items };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, store: null, items: [] };
  }
}
