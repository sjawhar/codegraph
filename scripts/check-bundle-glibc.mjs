import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const [bundle] = process.argv.slice(2);
assert(bundle, 'usage: node check-bundle-glibc.mjs <unpacked Linux bundle>');
const compare = new Intl.Collator('en', { numeric: true }).compare;

function highestGlibcImport(file) {
  const symbols = execFileSync('objdump', ['-T', file], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    maxBuffer: 32 * 1024 * 1024,
  });
  assert(symbols.includes('DYNAMIC SYMBOL TABLE:'), `No dynamic symbol table in ${file}`);
  let highest;
  for (const [, version, symbol] of symbols.matchAll(/\*UND\*[^\n]*\(GLIBC_([^)]*)\)[ \t]+(\S+)/g)) {
    assert(/^\d+(?:\.\d+)+$/.test(version), `${file} imports unsupported GLIBC_${version} (${symbol})`);
    if (!highest || compare(version, highest.version) > 0) highest = { version, symbol };
  }
  return highest;
}

const floor = highestGlibcImport(join(bundle, 'node'));
assert(floor, 'Bundled Node has no versioned glibc imports');
console.log(`node requires GLIBC_${floor.version} (${floor.symbol})`);
assert(statSync(join(bundle, 'lib', 'dist', 'db', 'codegraph-fts-scorer.so')).isFile());
assert(statSync(join(bundle, 'lib', 'dist', 'shared', 'source-witness-linux.node')).isFile());

for (const entry of readdirSync(bundle, { recursive: true, withFileTypes: true })) {
  if (!(entry.isFile() || entry.isSymbolicLink()) || !/\.(?:node|so(?:\.[^/]+)?)$/.test(entry.name)) continue;
  const file = join(entry.parentPath, entry.name);
  const required = highestGlibcImport(file);
  if (!required) {
    console.log(`${file} has no versioned glibc imports`);
    continue;
  }
  const requirement = `${file} requires GLIBC_${required.version} (${required.symbol})`;
  if (compare(required.version, floor.version) > 0) {
    console.error(`${requirement}, newer than bundled Node's GLIBC_${floor.version}`);
    process.exitCode = 1;
  } else {
    console.log(requirement);
  }
}
