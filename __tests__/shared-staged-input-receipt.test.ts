import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_SCHEDULE } from '../src/shared/replay-dependency-schedule';
import { generationDirectory, openSharedIndex } from '../src/shared/store';

// A sync stages a private overlay and publishes the input receipt into it. The
// stage is either a fresh database or a sparse copy of the previous overlay,
// which already holds the receipt of the previous publication.
const repo = 'github.com/example/staged-input-receipt';
const provider = 'package staged\nfunc editedTarget() {}\n';
const established = 'package staged\nfunc absentBackground0() {}\n';
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

async function createCheckout(): Promise<{ checkout: SharedCheckout; generation: string }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-staged-receipt-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, 'go.mod', 'module example.com/staged\n\ngo 1.22\n');
  write(root, 'reader.go', 'package staged\nfunc reader() { editedTarget() }\n');
  write(root, 'background.go', 'package staged\nfunc background() {\n  absentBackground0()\n}\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  // A base without a dependency schedule, as an older base has, gives overlays in
  // rollback-journal mode. The sparse patch route copies only such a sealed overlay.
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      expect(db.prepare(`DELETE FROM ${DEPENDENCY_SCHEDULE}`).run().changes).toBe(1);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

interface Receipt {
  tables: number;
  root: unknown;
  rows: Array<{ digest: string; payload: string }>;
}

// A product reader holds shared-init.lock shared, and a sync in this process
// refuses while one is open (ruling 204). Each read closes before the next sync.
function readReceipt(checkout: SharedCheckout): Receipt {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  if (!connection) throw new Error(`The published overlay did not open (${status.state})`);
  try {
    const db = connection.getDb();
    const tables: number = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema
      WHERE type = 'table' AND name = 'overlay_input_receipt'`).get()?.n;
    return {
      tables,
      root: db.prepare("SELECT value FROM main.project_metadata WHERE key = 'shared_overlay_input_root_v1'").get()?.value,
      rows: tables ? db.prepare('SELECT digest, payload FROM main.overlay_input_receipt ORDER BY digest').all() : [],
    };
  } finally { connection.close(); }
}

// A receipt row is [prefix, input digest or null, children]. The rows that carry
// an input are the files whose input the overlay holds apart from the base.
function receiptFiles(receipt: Receipt): string[] {
  return receipt.rows.flatMap(row => {
    const [prefix, input]: unknown[] = JSON.parse(row.payload);
    return typeof prefix === 'string' && input !== null ? [prefix] : [];
  }).sort();
}

// Publishes the final inputs of both tests from a clean predecessor, which stages
// a fresh database. Its receipt is the oracle for a publication after a delta.
async function freshReceipt(): Promise<Receipt> {
  const { checkout, generation } = await createCheckout();
  write(checkout.root, 'established.go', established);
  write(checkout.root, 'replacement.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  const receipt = readReceipt(checkout);
  expect(receipt.tables).toBe(1);
  expect(receiptFiles(receipt)).toEqual(['established.go', 'replacement.go']);
  return receipt;
}

async function publishFirstDelta(checkout: SharedCheckout, generation: string): Promise<void> {
  write(checkout.root, 'provider.go', provider);
  write(checkout.root, 'established.go', established);
  expect(await syncShared(checkout)).toBe(generation);
  // The first delta stages a fresh database, so its publication creates the receipt.
  const first = readReceipt(checkout);
  expect(first.tables).toBe(1);
  expect(first.root).toEqual(expect.any(String));
  expect(receiptFiles(first)).toEqual(['established.go', 'provider.go']);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
}

async function observedSync(checkout: SharedCheckout,
  change: (options: replay.ReplayOverlayOptions) => replay.ReplayOverlayOptions = options => options) {
  const results: replay.OverlayReplay[] = [];
  const run = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run(change(options));
    results.push(result);
    return result;
  });
  try {
    const outcome = await syncShared(checkout)
      .then(generation => ({ generation }), (error: unknown) => ({ error: String(error) }));
    return { results, outcome };
  } finally { observer.mockRestore(); }
}

test.runIf(process.platform === 'linux')('publishes the input receipt into a sparse copy of the previous overlay', async () => {
  const { checkout, generation } = await createCheckout();
  await publishFirstDelta(checkout, generation);
  const { results, outcome } = await observedSync(checkout);
  // The stage is the patch route's copy of the previous overlay, not a fresh database.
  expect(results).toHaveLength(1);
  expect(results[0], results[0]!.replayWork.sparsePublicationFallback).toHaveProperty('publication.kind', 'patched');
  expect(results[0]!.publication).not.toHaveProperty('apply');
  expect(outcome).toEqual({ generation });
  const patched = readReceipt(checkout);
  expect(receiptFiles(patched)).toEqual(['established.go', 'replacement.go']);
  expect(patched).toEqual(await freshReceipt());
}, 180_000);

test.runIf(process.platform === 'linux')('creates the input receipt in a fresh stage after a previous delta', async () => {
  const { checkout, generation } = await createCheckout();
  await publishFirstDelta(checkout, generation);
  const { results, outcome } = await observedSync(checkout, options => ({ ...options, forceExactReplay: true }));
  // An exact replay stages a fresh database even though the previous overlay has a receipt.
  expect(results).toHaveLength(1);
  expect(results[0]).not.toHaveProperty('publication');
  expect(outcome).toEqual({ generation });
  const exact = readReceipt(checkout);
  expect(exact.tables).toBe(1);
  expect(receiptFiles(exact)).toEqual(['established.go', 'replacement.go']);
  expect(exact).toEqual(await freshReceipt());
}, 180_000);
