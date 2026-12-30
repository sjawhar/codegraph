const { execFileSync } = require('node:child_process');
const { copyFileSync } = require('node:fs');
const path = require('node:path');

if (process.platform === 'linux') {
  const root = path.join(__dirname, '..');
  const dist = path.join(root, 'dist', 'db');
  const scorer = 'codegraph-fts-scorer.so';
  execFileSync('bash', [path.join(__dirname, 'build-fts-scorer.sh'), `linux-${process.arch}`, dist], {
    stdio: 'inherit',
    env: { ...process.env, CODEGRAPH_LINUX_BUNDLE_CC: process.env.CODEGRAPH_LINUX_BUNDLE_CC || process.env.CC || 'cc' },
  });
  // Vitest also loads the SQLite adapter directly from src.
  copyFileSync(path.join(dist, scorer), path.join(root, 'src', 'db', scorer));
}
