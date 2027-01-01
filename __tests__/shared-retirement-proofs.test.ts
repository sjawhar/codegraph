import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared } from '../src/shared/init';

// Only the source test's ranking loader differs from the packaged CLI.
vi.mock('../src/db/fts-scorer', () => ({
  ...require('../dist/db/fts-scorer'),
  loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
}));

const repo = 'github.com/example/retirement-proofs';
const shmRepo = 'github.com/example/retirement-proofs-shm';
const extFilesystem = 0xef53;
const tmpfsFilesystem = 0x01021994;
const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const texts: Record<string, string> = {
  'alpha.ts': 'export function alphaProof() { return 1; }\n',
  'sub/beta.ts': 'export const betaProof = 2;\n',
};
/** Plan task s1's "4 MiB hole-only file": written as one hole, with no data block. */
const hole = 'hole.ts';
const holeBytes = 4 * 1024 * 1024;
const fixturePaths = [...Object.keys(texts), hole].sort();
const shmIsTmpfs = process.platform === 'linux' && fs.existsSync('/dev/shm') && fs.statfsSync('/dev/shm').type === tmpfsFilesystem;

interface Proof {
  path: string;
  kind: string;
  digest: string;
  overlayRevision: number;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  inode: string;
  view: string;
  [key: string]: unknown;
}

interface Reply {
  contentCheck: string;
  mismatched: string[];
  unreadable: string[];
  publication?: { overlayRevision: number };
  proofs?: Proof[];
  [key: string]: unknown;
}

function writeFixture(directory: string, origin: string, punchHoles = false) {
  for (const [name, text] of Object.entries(texts)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  }
  fs.writeFileSync(path.join(directory, hole), '');
  fs.truncateSync(path.join(directory, hole), holeBytes);
  git(directory, ['init', '-q', '--initial-branch=main']);
  git(directory, ['remote', 'add', 'origin', `https://${origin}.git`]);
  git(directory, ['add', '.']);
  git(directory, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  if (punchHoles) {
    // Git hashes through mmap, which fills tmpfs holes. Punch the file's hole again with its
    // size and mtime kept, and tell Git to ignore the ctime, so the entry stays clean.
    git(directory, ['config', 'core.trustctime', 'false']);
    const filename = path.join(directory, hole);
    const times = path.join(directory, '.git', 'hole-times');
    execFileSync('touch', ['-r', filename, times]);
    execFileSync('fallocate', ['--punch-hole', '--offset', '0', '--length', String(holeBytes), filename]);
    execFileSync('touch', ['-r', times, filename]);
  }
}

/** Wait, with a bound, until every fixture file's change time is more than a second old, and assert it. */
async function settle(directory: string) {
  const newest = () => Math.max(...fixturePaths.map(name => fs.statSync(path.join(directory, name)).ctimeMs));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && Date.now() - newest() <= 1_100) await delay(50);
  expect(Date.now() - newest(), 'fixture change times did not age past one second').toBeGreaterThan(1_100);
}

function publishedRows(base: string): Map<string, { kind: string; value: string }> {
  const { db } = createDatabase(base, { readOnly: true, mustExist: true });
  try {
    return new Map(db.prepare('SELECT path, kind, value FROM retirement_content').all()
      .map(row => [String(row.path), { kind: String(row.kind), value: String(row.value) }]));
  } finally { db.close(); }
}

describe.runIf(process.platform === 'linux')('shared retirement proofs', () => {
  let temp = '';
  let root = '';
  let base = '';
  let spy = '';
  let checkout: SharedCheckout;
  let shmTemp = '';
  let shmRoot = '';
  let shmCheckout: SharedCheckout | null = null;
  let coldProofs: Proof[] = [];

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-proofs-'));
    root = path.join(temp, 'checkout');
    const store = path.join(temp, 'store');
    const config = path.join(temp, 'shared.json');
    writeFixture(root, repo);
    const repositories = [{ repo, defaultBranch: 'main', sourceClone: root }];
    if (shmIsTmpfs) {
      shmTemp = fs.mkdtempSync('/dev/shm/codegraph-retirement-proofs-');
      shmRoot = path.join(shmTemp, 'checkout');
      writeFixture(shmRoot, shmRepo, true);
      repositories.push({ repo: shmRepo, defaultBranch: 'main', sourceClone: shmRoot });
    }
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(config, JSON.stringify({ store, repositories }));
    const { generation } = await buildBase(repo);
    base = path.join(store, repo, 'bases', generation, 'codegraph.db');
    const configured = sharedCheckout(root);
    if (!configured) throw new Error('Missing shared retirement proofs fixture');
    checkout = configured;
    await initShared(checkout);
    if (shmIsTmpfs) {
      await buildBase(shmRepo);
      shmCheckout = sharedCheckout(shmRoot);
      if (!shmCheckout) throw new Error('Missing tmpfs retirement proofs fixture');
      await initShared(shmCheckout);
    }
    spy = path.join(temp, 'payload-bytes.cjs');
    // Counts the payload bytes each read returns for a checkout file, outside Git and the index directory.
    fs.writeFileSync(spy, `
const fs = require('node:fs');
const log = process.env.SPY_LOG;
const root = process.env.SPY_ROOT;
const readSync = fs.readSync;
fs.readSync = (fd, ...rest) => {
  const count = readSync(fd, ...rest);
  let target = '';
  try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch {}
  if (count > 0 && target.startsWith(root + '/') && !/\\/(\\.git|\\.codegraph)(\\/|$)/.test(target)) {
    fs.appendFileSync(log, JSON.stringify({ path: target.slice(root.length + 1), bytes: count }) + '\\n');
  }
  return count;
};
require('node:module').syncBuiltinESMExports();
`);
  }, 300_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
    if (shmTemp) fs.rmSync(shmTemp, { recursive: true, force: true });
  });

  function requireExt4(ctx: TestContext) {
    if (fs.statfsSync(root).type !== extFilesystem) ctx.skip();
  }

  /** Run the real CLI's verifier on `checkoutRoot` and count the payload bytes it read, by checkout path. */
  function runVerifier(request: Record<string, unknown>, checkoutRoot = root) {
    const log = path.join(temp, `reads-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
    const body = JSON.stringify({ checkout: checkoutRoot, directory: '.codegraph', budgetMS: 30_000, ...request });
    const fd = fs.openSync(checkoutRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const result = spawnSync(process.execPath, [
        ...WASM_RUNTIME_FLAGS, '--require', spy, cli, 'retirement-verifier', '--native-root-fd', '3',
      ], {
        cwd: checkoutRoot, encoding: 'utf8', input: `${body}\n`, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 60_000,
        env: {
          ...process.env, CODEGRAPH_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          SPY_LOG: log, SPY_ROOT: checkoutRoot,
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const bytes = new Map<string, number>(fixturePaths.map(name => [name, 0]));
      if (fs.existsSync(log)) {
        for (const line of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
          const event = JSON.parse(line) as { path: string; bytes: number };
          bytes.set(event.path, (bytes.get(event.path) ?? 0) + event.bytes);
        }
      }
      return { reply: JSON.parse(result.stdout) as Reply, bytes: Object.fromEntries(bytes) };
    } finally { fs.closeSync(fd); }
  }

  const sizeOf = (name: string) => Buffer.byteLength(texts[name]!);
  const nothingRead = Object.fromEntries(fixturePaths.map(name => [name, 0]));

  it.for([
    ['microvm', { route: 'microvm' }],
    ['native-runc', { route: 'native-runc', roleMounts: [] }],
  ] as const)('%s on ext4: the cold path reads every data byte and returns a proof for each file; the reused-proof path reads 0 payload bytes',
    async ([, request], ctx) => {
      requireExt4(ctx);
      // The hole-only file has no data block, so the qualified extent read skips all of it.
      expect(fs.statSync(path.join(root, hole)).blocks).toBe(0);
      await settle(root);
      const cold = runVerifier(request);
      expect(cold.reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
      expect(cold.bytes).toEqual({ 'alpha.ts': sizeOf('alpha.ts'), 'sub/beta.ts': sizeOf('sub/beta.ts'), [hole]: 0 });
      const proofs = cold.reply.proofs ?? [];
      expect(proofs.map(proof => proof.path).sort()).toEqual(fixturePaths);
      const published = publishedRows(base);
      for (const proof of proofs) {
        const stats = fs.statSync(path.join(root, proof.path), { bigint: true });
        expect(proof).toMatchObject({
          kind: published.get(proof.path)!.kind, digest: published.get(proof.path)!.value,
          overlayRevision: cold.reply.publication!.overlayRevision,
          size: String(stats.size), mtimeNs: String(stats.mtimeNs), ctimeNs: String(stats.ctimeNs), inode: String(stats.ino),
          view: expect.any(String),
        });
      }

      const reused = runVerifier({ ...request, proofs });
      expect(reused.reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
      expect(reused.bytes).toEqual(nothingRead);
      // The reply carries the current proofs, so the owner can send them again.
      expect(reused.reply.proofs).toEqual(proofs);
      coldProofs = proofs;
    }, 180_000);

  const alter: Array<[string, (proof: Proof) => Record<string, unknown>]> = [
    ['kind', proof => ({ ...proof, kind: 'excluded' })],
    ['revision', proof => ({ ...proof, overlayRevision: proof.overlayRevision + 1 })],
    ['size', proof => ({ ...proof, size: String(BigInt(proof.size) + 1n) })],
    ['mtimeNs', proof => ({ ...proof, mtimeNs: String(BigInt(proof.mtimeNs) - 1n) })],
    ['ctimeNs', proof => ({ ...proof, ctimeNs: String(BigInt(proof.ctimeNs) - 1n) })],
    ['inode', proof => ({ ...proof, inode: String(BigInt(proof.inode) + 1n) })],
    ['digest', proof => ({ ...proof, digest: `${proof.digest.slice(0, -1)}${proof.digest.endsWith('0') ? '1' : '0'}` })],
    ['view', proof => ({ ...proof, view: `${proof.view}-other` })],
    ['a missing digest', ({ digest: _digest, ...proof }) => proof],
    ['an unknown kind', proof => ({ ...proof, kind: 'binary' })],
  ];

  it.for(alter)('a proof that differs from the current file only in %s makes the verifier read that file, and never refuses',
    async ([, change], ctx) => {
      requireExt4(ctx);
      if (!coldProofs.length) throw new Error('The cold-path case must run first and return proofs');
      await settle(root);
      const proofs = coldProofs.map(proof => (proof.path === 'alpha.ts' ? change(proof) : proof));
      const { reply, bytes } = runVerifier({ route: 'microvm', proofs });
      expect(reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
      expect(bytes).toEqual({ ...nothingRead, 'alpha.ts': sizeOf('alpha.ts') });
    }, 120_000);

  it('a proofs value that is not a list never refuses, and every file is read', async ctx => {
    requireExt4(ctx);
    await settle(root);
    const { reply, bytes } = runVerifier({ route: 'microvm', proofs: 'not-a-list' });
    expect(reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
    expect(bytes).toEqual({ 'alpha.ts': sizeOf('alpha.ts'), 'sub/beta.ts': sizeOf('sub/beta.ts'), [hole]: 0 });
  }, 120_000);

  it('microvm on tmpfs, a view not qualified for extents: the cold path and the repeat with its proofs each read the full logical bytes', async ctx => {
    if (!shmIsTmpfs || !shmCheckout) ctx.skip();
    const stats = fs.statSync(path.join(shmRoot, hole));
    expect(stats.size).toBe(holeBytes);
    // The file really is a hole on tmpfs, so an extent read would skip its bytes.
    expect(stats.blocks * 512).toBeLessThan(holeBytes);
    await settle(shmRoot);
    const all = { 'alpha.ts': sizeOf('alpha.ts'), 'sub/beta.ts': sizeOf('sub/beta.ts'), [hole]: holeBytes };
    const cold = runVerifier({ route: 'microvm' }, shmRoot);
    expect(cold.reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
    expect(cold.bytes).toEqual(all);
    // A dense read holds no writer-exclusion witness, so it gives no reusable proof (ruling 149).
    const repeat = runVerifier({ route: 'microvm', proofs: cold.reply.proofs ?? [] }, shmRoot);
    expect(repeat.reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
    expect(repeat.bytes).toEqual(all);
  }, 180_000);
});
