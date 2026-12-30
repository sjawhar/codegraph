const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, realpathSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

if (process.platform === 'linux') {
  const [output = 'dist/shared', bundledHeaders] = process.argv.slice(2);
  const installedHeaders = resolve(dirname(realpathSync(process.execPath)), '../include/node');
  const headers = bundledHeaders || [installedHeaders, '/usr/include/node']
    .find(directory => existsSync(join(directory, 'node_api.h')));
  if (!headers) throw new Error('Building the CodeGraph retirement verifier requires the Node.js development headers');

  mkdirSync(output, { recursive: true });
  const compiler = process.env.CODEGRAPH_LINUX_BUNDLE_CC || process.env.CC || 'cc';
  execFileSync(compiler, [
    '-std=c99', '-O2', '-fPIC', '-fvisibility=hidden', '-Wall', '-Wextra', '-Werror', '-shared', '-pthread',
    '-I', headers, resolve(__dirname, '../src/shared/source-witness-linux.c'),
    '-o', join(output, 'source-witness-linux.node'),
  ], { stdio: 'inherit' });
}
