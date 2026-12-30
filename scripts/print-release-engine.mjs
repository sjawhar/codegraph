import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [archive] = process.argv.slice(2);
if (!archive) throw new Error('usage: node scripts/print-release-engine.mjs <linux-x64 archive>');

const scratch = mkdtempSync(join(tmpdir(), 'codegraph-release-engine-'));
try {
  execFileSync('tar', ['-xzf', archive, '-C', scratch]);
  const cli = join(scratch, 'codegraph-linux-x64', 'bin', 'codegraph');
  const { engine } = JSON.parse(execFileSync(cli, ['base', 'engine-id'], {
    cwd: scratch,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: scratch, CODEGRAPH_TELEMETRY: '0' },
  }));
  if (!engine || typeof engine !== 'object' || Array.isArray(engine)) {
    throw new Error('The Linux x64 archive did not report an engine object');
  }
  console.log(JSON.stringify(engine));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
