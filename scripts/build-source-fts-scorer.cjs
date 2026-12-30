const { execFileSync } = require('node:child_process');
const path = require('node:path');

if (process.platform === 'linux') {
  execFileSync('bash', [path.join(__dirname, 'build-fts-scorer.sh'), `linux-${process.arch}`, 'dist/db'], {
    stdio: 'inherit',
    env: { ...process.env, CODEGRAPH_LINUX_BUNDLE_CC: process.env.CODEGRAPH_LINUX_BUNDLE_CC || process.env.CC || 'cc' },
  });
}
