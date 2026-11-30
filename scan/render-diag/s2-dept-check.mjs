// S2 Loop 17 fix-1 unit check: runtime department order (static taxonomy
// + API appends) x departmentsBn, in bn mode. No browser needed.
import { departments, applyApiDepartments } from "/home/hatch/workspace/nook/public/market-assets/taxonomy.js";
import { departmentLabel, updateLanguage } from "/home/hatch/workspace/nook/public/market-assets/store-language.js";

const res = await fetch("http://127.0.0.1:3001/api/v1/departments");
const api = (await res.json()).data;
applyApiDepartments(api);
updateLanguage("bn");
const bnRe = /[\u0980-\u09FF]/;
let fail = 0;
console.log(`runtime departments: ${departments.length}`);
for (const [i, [id, name]] of departments.entries()) {
  const label = departmentLabel(name, i);
  const ok = bnRe.test(label);
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"} [${i}] ${id} | ${name} -> ${label}`);
}
const prime = departments.findIndex(([id]) => id === "prime");
console.log(`prime index=${prime} label=${departmentLabel("Streaming & Video", prime)}`);
console.log(fail === 0 ? "ALL BANGAL" : `${fail} FAILURES`);
process.exit(fail === 0 ? 0 : 1);
