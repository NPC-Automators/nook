import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SourceTextModule } from 'node:vm';

const publicDir = resolve('public');
const assets = join(publicDir, 'market-assets');
function moduleFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return moduleFiles(file);
    return entry.name.endsWith('.js') ? [file] : [];
  });
}

const entries = moduleFiles(assets);
let failures = 0;
for (const entry of entries) {
  const modules = new Map();
  const load = file => {
    if (!modules.has(file)) {
      modules.set(file, new SourceTextModule(readFileSync(file, 'utf8'), { identifier: pathToFileURL(file).href }));
    }
    return modules.get(file);
  };
  try {
    await load(entry).link((specifier, importer) => load(specifier.startsWith('/')
      ? resolve(publicDir, `.${specifier}`)
      : fileURLToPath(new URL(specifier, importer.identifier))));
  } catch (err) {
    console.error(`${relative(publicDir, entry)} ${err.message}`);
    failures++;
  }
}
if (failures) process.exitCode = 1;
else console.log(`Linked ${entries.length} frontend modules`);
