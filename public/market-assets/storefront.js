import { departments } from "./taxonomy.js";
import { esc, read, write, url } from "./suite-data.js";
import { label, t, storeLanguage, updateLanguage, departmentLabel, displayNumber } from "./store-language.js";
import { icons } from "./icons.js";

const icon = (name) => `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
export const deliveryCities = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Other district"];
export const deliveryCity = () => {
  const stored = read("delivery-city", deliveryCities[0]);
  return deliveryCities.includes(stored) ? stored : deliveryCities[0];
};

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
          ${departments.map(([key, name], index) => `<option value="${key}" ${key === department ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`).join("")}
        </select>
        <label class="sr-only" for="search">${label("Search products")}</label>
        <input id="search" type="search" name="q" placeholder="${label("Search Nook")}" maxlength="140" autocomplete="off">
        <button type="submit" aria-label="${label("Search")}">${icon("magnifying-glass")}</button>
      </form>
      <button class="market-header-action market-language" type="button" data-header="language" aria-label="${t("Change language", "ভাষা বদলান")}"><strong>${t("EN", "বাংলা")}</strong></button>
      <a class="market-header-action market-account" href="${url("account")}"><span><small>${label("Your account")}</small><strong>${label("Account & Lists")}</strong></span></a>
      <a class="market-header-action market-orders" href="${url("orders")}"><span><small>${label("Returns")}</small><strong>${label("& Orders")}</strong></span></a>
      ${home
        ? `<button type="button" class="market-header-action market-cart" id="cart-button" data-panel="cart" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b id="cart-count" aria-hidden="true">${displayNumber(count)}</b></button>`
        : `<a class="market-header-action market-cart" href="${url("cart")}" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b aria-hidden="true">${displayNumber(count)}</b></a>`}
    </div>
    <nav class="market-nav" aria-label="${label("Marketplace sections")}">
      <button type="button" data-header="departments" aria-haspopup="dialog">${icon("list")} ${label("All")}</button>
      ${nav.map(([text, path], i) => `<a href="${path}" ${i === nav.length - 1 ? 'class="market-sell"' : ""}>${label(text)}</a>`).join("")}
    </nav>`;
}

export function bindStorefrontHeader(container, onDelivery) {
  const drawer = document.createElement("dialog");
  drawer.className = "market-drawer";
  drawer.setAttribute("aria-labelledby", "market-drawer-title");
  document.body.append(drawer);
  container.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-header]");
    if (!trigger) return;
    const isDelivery = trigger.dataset.header === "delivery";
    const isLanguage = trigger.dataset.header === "language";
    drawer.classList.toggle("delivery-dialog", isDelivery || isLanguage);
    drawer.innerHTML = `
      <header class="market-drawer-title">
        <h2 id="market-drawer-title">${isLanguage ? t("Language", "ভাষা") : label(isDelivery ? "Delivery location" : "Shop by department")}</h2>
        <form method="dialog"><button type="submit" aria-label="${label("Close")}">${icon("x")}</button></form>
      </header>
      ${isLanguage
        ? `<form class="market-destination market-localization"><label>${t("Shopping language", "কেনাকাটার ভাষা")}<select name="language"><option value="en">English</option><option value="bn" ${storeLanguage() === "bn" ? "selected" : ""}>বাংলা</option></select></label><button class="solid">${t("Save language", "ভাষা সংরক্ষণ করুন")}</button></form>`
        : isDelivery ? `<form class="market-destination"><label>${label("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${label(city)}</option>`).join("")}</select></label><button class="solid">${label("Save location")}</button></form>`
        : `<div class="market-departments"><a href="${url("categories")}"><strong>${label("Browse all departments")}</strong>${icon("arrow-right")}</a>${departments.map(([id, name], index) => `<a href="/?department=${id}#catalogue">${esc(departmentLabel(name, index))}${icon("arrow-right")}</a>`).join("")}</div>`}`;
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
}
