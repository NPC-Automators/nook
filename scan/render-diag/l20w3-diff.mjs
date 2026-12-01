// l20w3-diff.mjs — programmatic diff of Loop 20 decisions JSON vs Loop 19's.
import fs from "node:fs";
const a = JSON.parse(fs.readFileSync("l19w3-verify.json", "utf8")); // Loop 19 baseline
const b = JSON.parse(fs.readFileSync("l20w3-verify.json", "utf8")); // Loop 20
const diffs = [];
function walk(pa, pb, path) {
  if (typeof pa !== typeof pb) { diffs.push({ path, l19: pa, l20: pb }); return; }
  if (pa && typeof pa === "object") {
    const keys = new Set([...Object.keys(pa), ...Object.keys(pb)]);
    for (const k of keys) {
      if (!(k in pa)) diffs.push({ path: path ? `${path}.${k}` : k, l19: undefined, l20: pb[k] });
      else if (!(k in pb)) diffs.push({ path: path ? `${path}.${k}` : k, l19: pa[k], l20: undefined });
      else walk(pa[k], pb[k], path ? `${path}.${k}` : k);
    }
  } else if (pa !== pb) diffs.push({ path, l19: pa, l20: pb });
}
walk(a, b, "");
console.log(`CHANGED VALUES: ${diffs.length}`);
for (const d of diffs) console.log(`- ${d.path}: ${JSON.stringify(d.l19)} -> ${JSON.stringify(d.l20)}`);
fs.writeFileSync("l20w3-verify-diff.json", JSON.stringify(diffs, null, 1));
