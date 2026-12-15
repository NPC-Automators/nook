// Nook Affiliate Dashboard language (2026-12-15 speed fix).
// The dashboard only needs t/storeLanguage/updateLanguage/
// displayNumber/bnDigits, but importing store-language.js pulled
// the full 472 KB storefront dictionary (labels, departments,
// help copy) into every affiliate page load, gate included.
// This module mirrors that file's exact semantics for the five
// exports the dashboard uses: same localStorage key, same
// en/bn values, same document lang tracking, same bn digits.
// Storefront pages keep using store-language.js unchanged, and
// the shared key keeps the EN/Bangla choice in sync everywhere.
const key = "nook-market-store-language";
let current = "en";
try {
  current = localStorage.getItem(key) === "bn" ? "bn" : "en";
} catch {}
if (typeof document !== "undefined") document.documentElement.lang = current;
export const storeLanguage = () => current;
export function updateLanguage(value) {
  current = value === "bn" ? "bn" : "en";
  try {
    localStorage.setItem(key, current);
  } catch {}
  if (typeof document !== "undefined") {
    document.documentElement.lang = current;
  }
}
export const t = (english, bangla) => (current === "bn" ? bangla : english);
// Formatter follows the live language (the storefront module
// captured it once at load; the dashboard re-renders on toggle,
// so numbers now switch digits with the rest of the UI).
const formatters = {
  en: new Intl.NumberFormat("en-BD"),
  bn: new Intl.NumberFormat("bn-BD"),
};
export const displayNumber = (value) => formatters[current].format(value);
const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
export const bnDigits = (value) =>
  String(value).replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)]);
