'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function checkEntries(createInputReader, readerPath, root) {
  fs.mkdirSync(path.join(root, '.codegraph'));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'project.ts'), 'export const project = 1;\n');
  fs.symlinkSync('src', path.join(root, 'link'), 'dir');

  const input = createInputReader(root);
  const filter = Array.prototype.filter;
  const filterInputs = [];
  let entries;
  Array.prototype.filter = function (...args) {
    const caller = new Error().stack?.split('\n')[2];
    if (caller?.includes(`${readerPath}:`)) filterInputs.push(this.length);
    return Reflect.apply(filter, this, args);
  };
  try {
    entries = input.listEntries('.');
  } finally {
    Array.prototype.filter = filter;
  }

  const expectedTypes = new Map([
    ['.codegraph', true], ['.git', true], ['link', false], ['project.ts', false], ['src', true],
  ]);
  const names = fs.readdirSync(root);
  assert.deepEqual([...names].sort(), [...expectedTypes.keys()].sort(), 'Fixture must contain every entry');
  const expected = names.map((name) => ({ name, directory: expectedTypes.get(name) }));
  assert.deepEqual(entries, expected, 'Standalone directory entries and order must match');
  const sharedReader = createInputReader(root, undefined, { omitIndexState: true });
  assert.deepEqual(sharedReader.listEntries('.'), expected.filter(({ name }) => name !== '.git' && name !== '.codegraph'),
    'The shared reader must omit index state');
  return { entryCount: entries.length, filterInputs };
}

const [distArg] = process.argv.slice(2);
assert.ok(distArg && process.argv.length === 3, 'Usage: node check-standalone-load.cjs <dist-directory>');
assert.ok(!process.env.CODEGRAPH_SHARED_CONFIG, 'Run with CODEGRAPH_SHARED_CONFIG unset');
const dist = fs.realpathSync(distArg);
const sharedDir = path.join(dist, 'shared') + path.sep;
const cachedShared = () => Object.keys(require.cache)
  .filter((file) => file.startsWith(sharedDir))
  .map((file) => path.relative(dist, file))
  .sort();
assert.deepEqual(cachedShared(), [], 'Start in a fresh Node process');
const { CodeGraph } = require(path.join(dist, 'index.js'));
assert.equal(typeof CodeGraph.openSync, 'function', 'Entry point must expose CodeGraph');
const shared = cachedShared();

const readerPath = fs.realpathSync(path.join(dist, 'resolution', 'input-reader.js'));
const { createInputReader } = require(readerPath);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-standalone-load-'));
try {
  const { entryCount, filterInputs } = checkEntries(createInputReader, readerPath, root);
  if (shared.length) {
    console.error(`M2: standalone require loaded ${shared.length} dist/shared modules: ${shared.join(', ')}`);
  }
  if (filterInputs.length) {
    console.error(`M2: standalone listEntries made ${filterInputs.length} extra array filter pass(es) over input lengths: ${filterInputs.join(', ')}`);
  }
  if (shared.length || filterInputs.length) process.exitCode = 1;
  else console.log(`M2: zero dist/shared modules, zero listEntries filters, ${entryCount} entries match`);
} finally {
  fs.rmSync(root, { force: true, recursive: true });
}
