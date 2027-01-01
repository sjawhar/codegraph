// Record attempts before calling fs so failures and swallowed errors are visible.
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { resolve } = require('node:path');
const { fileURLToPath } = require('node:url');

const { path, trace } = JSON.parse(process.env.CODEGRAPH_TEST_CONFIG_ACCESS);
const append = fs.appendFileSync;
const record = (event) => append(trace, `${JSON.stringify(event)}\n`);

function recordPath(method, value) {
  if (value instanceof URL && value.protocol === 'file:') value = fileURLToPath(value);
  if (Buffer.isBuffer(value)) value = value.toString();
  if (typeof value === 'string' && resolve(value) === path) record({ method, path });
}

function observe(api, method, pathCount = 1) {
  const original = api[method];
  if (typeof original !== 'function') return;
  api[method] = Object.assign(function (...args) {
    for (const value of args.slice(0, pathCount)) recordPath(method, value);
    return original.apply(this, args);
  }, original);
}

for (const method of ['access', 'appendFile', 'chmod', 'chown', 'exists', 'lchmod', 'lchown', 'lstat', 'lutimes',
  'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate',
  'unlink', 'utimes', 'writeFile']) {
  observe(fs, method);
  observe(fs, `${method}Sync`);
  observe(fs.promises, method);
}
for (const method of ['copyFile', 'cp', 'link', 'rename', 'symlink']) {
  observe(fs, method, 2);
  observe(fs, `${method}Sync`, 2);
  observe(fs.promises, method, 2);
}
for (const method of ['createReadStream', 'createWriteStream', 'openAsBlob', 'watch', 'watchFile']) observe(fs, method);
observe(fs.promises, 'watch');
observe(fs.realpath, 'native');
observe(fs.realpathSync, 'native');
syncBuiltinESMExports();
record({ ready: true });
