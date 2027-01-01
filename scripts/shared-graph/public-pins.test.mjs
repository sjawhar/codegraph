import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// Ruling 212: public source holds no Agent Infrastructure commit ID or digest. Those values are
// private, so this scan cannot hold them. It looks where public source kept them: a line that
// names agent-infra beside a 40- or 64-hex literal (the pairs in fixtures.mjs `pinned` and
// cluster-job.cjs `pins`), and a JSON entry keyed by agent-infra that holds one (the entry in
// samples/manifest.json). A finding names the file, the line or JSON path and the form, never a
// value. Every value in this file is generated.
const root = fileURLToPath(new URL('../../', import.meta.url));
const hex = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/i;
const agentInfra = /agent-infra/i;

export function agentInfraPins(name, text) {
  const found = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (agentInfra.test(line) && hex.test(line)) found.push(`${name}:${index + 1} line`);
  });
  if (name.endsWith('.json')) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [...found, `${name} is not JSON, so its entries were not read`];
    }
    const walk = (node, path, inside) => {
      if (typeof node === 'string') {
        if (inside && hex.test(node)) found.push(`${name} ${path} json`);
      } else if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) walk(value, `${path}/${key}`, inside || agentInfra.test(key));
      }
    };
    walk(data, '', false);
  }
  return found;
}

function trackedScripts() {
  let listing;
  try {
    listing = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', 'scripts'], { encoding: 'utf8' });
  } catch (error) {
    throw new Error(`UNKNOWN: the scan reads the tracked files of a git checkout, and git ls-files failed (${error.message})`);
  }
  const files = listing.split('\0').filter(Boolean);
  assert(files.length > 0, 'UNKNOWN: git ls-files listed no tracked file under scripts/');
  return files;
}

test('no tracked scripts/ file pairs Agent Infrastructure with a commit ID or digest', () => {
  const files = trackedScripts();
  assert(files.includes('scripts/shared-graph/fixtures.mjs') && files.includes('scripts/shared-graph/cluster-job.cjs') &&
    files.includes('scripts/shared-graph/samples/manifest.json'), 'UNKNOWN: the listing misses a file that held the pins');
  const found = files.flatMap(file => agentInfraPins(file, readFileSync(join(root, file), 'utf8')));
  assert.deepEqual(found, []);
});

test('the scan finds a planted Agent Infrastructure pin in each form public source used', () => {
  const commit = () => randomBytes(20).toString('hex');
  const digest = () => randomBytes(32).toString('hex');
  const [a, b, oldBase] = [commit(), commit(), commit()];
  assert.deepEqual(agentInfraPins('fixtures.mjs', `export const pinned = {\n  'github.com/theorem-labs/agent-infra': ['${a}', '${b}'],\n};`),
    ['fixtures.mjs:2 line']);
  assert.deepEqual(agentInfraPins('cluster-job.cjs', `const pins = {\n  legion: ['${commit()}', '${commit()}'],\n  'agent-infra': ['${a.toUpperCase()}', '${b}'],\n};`),
    ['cluster-job.cjs:3 line']);
  const manifest = JSON.stringify({ version: 1, repositories: {
    'github.com/theorem-labs/agent-infra': { base: a, historySha256: digest(), sha256: digest(), old: { base: oldBase, sha256: digest() } },
    'github.com/cybermonklabs/legion': { base: commit(), historySha256: digest(), sha256: digest(), old: { base: commit(), sha256: digest() } },
  } }, null, 2);
  const entry = '/repositories/github.com/theorem-labs/agent-infra';
  assert.deepEqual(agentInfraPins('manifest.json', manifest),
    ['base', 'historySha256', 'sha256', 'old/base', 'old/sha256'].map(key => `manifest.json ${entry}/${key} json`));
  assert.deepEqual(agentInfraPins('other.mjs', `const legion = '${commit()}';\n// agent-infra ${a.slice(0, 12)}\n`), [],
    'a hex literal on a line that does not name agent-infra, or a short prefix, is not a pin');
});
