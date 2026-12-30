import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as store from '../src/shared/store';
import { generationDirectory, openSharedIndex, overlayPath, readRefusalMarker, refusalMarkerPath } from '../src/shared/store';

// The pending record must be written by a sync before it reads any checkout
// input, and a fresh reader must refuse until every input check has passed.
// The fault-injection and SIGKILL windows run against a built CLI in
// scripts/shared-graph/sync-controls.mjs; these cases hold the same contract
// on the source, with real file states and no mocked filesystem calls.

const repo = 'github.com/example/verification-pending';
const pendingReason = 'verification did not finish';
const original = 'export function staleAnchor() { return 9; }\n';
const resolverReason = 'input derived src/installed-import.ts';
const unprivileged = process.platform !== 'win32' && process.getuid?.() !== 0;
const temporary: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests; reads here need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0)) {
    // A mode-000 case restores its file, but a failed assertion can leave it unreadable.
    fs.chmodSync(directory, 0o700);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function scratch(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-${prefix}-`));
  temporary.push(directory);
  return directory;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

async function fixture(files: Record<string, string> = {}) {
  const directory = scratch('verification-pending');
  const root = path.join(directory, 'checkout');
  const storeDir = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', storeDir);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store: storeDir, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, '.gitignore', '/.codegraph/\nnode_modules/\n');
  write(root, 'src/main.ts', original);
  write(root, 'control.ts', 'export function control() { return 1; }\n');
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  return { root, checkout, generation, overlay, marker: refusalMarkerPath(overlay) };
}

function names(checkout: SharedCheckout, symbol: string): string[] {
  const { status, connection } = openSharedIndex(checkout);
  if (!connection) throw new Error(`Fresh read refused: ${status.state} ${status.refusal ?? ''}`);
  try {
    return connection.getDb().prepare('SELECT file_path AS path FROM nodes WHERE name = ? ORDER BY file_path')
      .all(symbol).map(row => String(row.path));
  } finally { connection.close(); }
}

function expectFreshReadRefused(checkout: SharedCheckout, reason: string): void {
  const { status, connection } = openSharedIndex(checkout);
  const opened = connection !== null;
  connection?.close();
  expect(opened, `fresh reader opened a ${status.state} graph instead of refusing with: ${reason}`).toBe(false);
  expect(status).toMatchObject({ state: 'needs-rebase', refusal: reason });
}

function storedRefusal(overlay: string): string | undefined {
  const { db } = createDatabase(overlay, { readOnly: true });
  try {
    return db.prepare("SELECT value FROM project_metadata WHERE key = 'shared_refusal'").get()?.value as string | undefined;
  } finally { db.close(); }
}

function markerFile(directory: string, record: unknown): string {
  const overlay = path.join(directory, 'overlay-test.db');
  fs.writeFileSync(refusalMarkerPath(overlay), JSON.stringify(record), { mode: 0o600 });
  return overlay;
}

test('the pending record carries no HEAD and a concrete refusal keeps its shape', () => {
  expect(store.VERIFICATION_PENDING).toBe(pendingReason);
  const directory = scratch('refusal-marker');
  const generation = '01234567-89ab-cdef-0123-456789abcdef';
  const head = 'a'.repeat(40);

  expect(readRefusalMarker(markerFile(directory, { generation, pending: true, reason: pendingReason })))
    .toEqual({ generation, reason: pendingReason, pending: true });
  expect(readRefusalMarker(markerFile(directory, { generation, head, reason: 'concrete reason' })))
    .toEqual({ generation, head, reason: 'concrete reason', pending: false });

  for (const invalid of [
    { generation, head, pending: true, reason: pendingReason },
    { generation, pending: true, reason: 'another reason' },
    { generation, pending: 'true', reason: pendingReason },
    { generation, head, pending: false, reason: 'concrete reason' },
    { generation, reason: 'concrete reason' },
    { generation, head: 'not-a-commit', reason: 'concrete reason' },
    { pending: true, reason: pendingReason },
  ]) {
    expect(() => readRefusalMarker(markerFile(directory, invalid)), JSON.stringify(invalid))
      .toThrow('Invalid shared refusal marker');
  }
});

test('beginVerification stores the pending record durably and endVerification removes it', () => {
  const directory = scratch('pending-record');
  const overlay = path.join(directory, 'overlay-test.db');
  const generation = '01234567-89ab-cdef-0123-456789abcdef';

  store.beginVerification(overlay, generation);
  const marker = refusalMarkerPath(overlay);
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ generation, pending: true, reason: pendingReason });
  expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(directory)).toEqual([path.basename(marker)]);
  expect(readRefusalMarker(overlay)).toEqual({ generation, reason: pendingReason, pending: true });

  store.endVerification(overlay);
  expect(fs.existsSync(marker)).toBe(false);
  store.endVerification(overlay);
  expect(fs.readdirSync(directory)).toEqual([]);
});

test.runIf(unprivileged)('beginVerification throws when the pending record cannot be stored', () => {
  const directory = scratch('pending-storage');
  const overlay = path.join(directory, 'overlay-test.db');
  fs.chmodSync(directory, 0o500);
  try {
    expect(() => store.beginVerification(overlay, '01234567-89ab-cdef-0123-456789abcdef')).toThrow(/EACCES/);
  } finally { fs.chmodSync(directory, 0o700); }
  expect(fs.readdirSync(directory)).toEqual([]);
});

const damaged = [
  {
    name: 'symlink-loop', code: 'ELOOP', run: true,
    damage: (file: string) => { fs.unlinkSync(file); fs.symlinkSync(path.basename(file), file); },
    restore: (file: string) => { fs.unlinkSync(file); fs.writeFileSync(file, original); },
  },
  {
    name: 'mode-000', code: 'EACCES', run: unprivileged,
    damage: (file: string) => fs.chmodSync(file, 0),
    restore: (file: string) => fs.chmodSync(file, 0o644),
  },
];

for (const { name, code, run, damage, restore } of damaged) {
  test.runIf(process.platform === 'linux' && run)(`${name}: a sync that cannot read a tracked file refuses fresh reads until a clean sync`, async () => {
    const { root, checkout, generation, overlay, marker } = await fixture();
    expect(names(checkout, 'staleAnchor')).toEqual(['src/main.ts']);
    const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    // The storage snapshot keeps the base lease while sync takes the checkout lock.
    const held = DatabaseConnection.openShared(overlay, base);
    const file = path.join(root, 'src/main.ts');
    try {
      const db = held.getDb();
      if (db.pragma('main.journal_mode', { simple: true }) !== 'wal') {
        db.exec('BEGIN');
        db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get();
      }
      damage(file);
      await expect(syncShared(checkout)).rejects.toThrow(code);
      expectFreshReadRefused(checkout, pendingReason);
      expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ generation, pending: true, reason: pendingReason });
      // A reader that opened before the sync keeps its pinned snapshot.
      expect(db.prepare("SELECT file_path AS path FROM nodes WHERE name = 'staleAnchor'").all())
        .toEqual([{ path: 'src/main.ts' }]);
    } finally {
      held.close();
      restore(file);
    }
    expect(await syncShared(checkout)).toBe(generation);
    expect(fs.existsSync(marker)).toBe(false);
    expect(names(checkout, 'staleAnchor')).toEqual(['src/main.ts']);
    expect(names(checkout, 'control')).toEqual(['control.ts']);
  });
}

test.runIf(process.platform === 'linux')('a sync after a stopped writer finishes verification and clears the pending record', async () => {
  const { root, checkout, generation, overlay, marker } = await fixture();
  // A writer stopped during verification leaves exactly this record behind.
  store.beginVerification(overlay, generation);
  expectFreshReadRefused(checkout, pendingReason);
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.existsSync(marker)).toBe(false);
  expect(names(checkout, 'staleAnchor')).toEqual(['src/main.ts']);

  store.beginVerification(overlay, generation);
  write(root, 'src/added.ts', 'export function addedAfterStop() { return 2; }\n');
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.existsSync(marker)).toBe(false);
  expect(names(checkout, 'addedAfterStop')).toEqual(['src/added.ts']);
});

test.runIf(process.platform === 'linux')('a mismatch found in verification replaces the pending record with the stored refusal', async () => {
  const { root, checkout, generation, overlay, marker } = await fixture({
    'src/installed-import.ts': "import { parseFixtureToken } from 'fixture-tokenlib';\nexport function callFixtureToken() { return parseFixtureToken('test'); }\n",
    'src/token.ts': 'export function parseFixtureToken(token: string) { return token; }\n',
  });
  write(root, 'node_modules/fixture-tokenlib/package.json', '{"name":"fixture-tokenlib","version":"1.0.0","main":"index.js"}\n');
  write(root, 'node_modules/fixture-tokenlib/index.js', 'exports.parseFixtureToken = token => token;\n');
  expect(git(root, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
  // Start from the record a stopped writer leaves, so the chain must replace it.
  store.beginVerification(overlay, generation);

  await expect(syncShared(checkout)).rejects.toThrow(`needs-rebase: ${resolverReason}`);
  expect(fs.existsSync(marker), 'the pending record shadowed the stored refusal').toBe(false);
  expect(storedRefusal(overlay)).toBe(resolverReason);
  expectFreshReadRefused(checkout, resolverReason);

  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
  expect(await syncShared(checkout)).toBe(generation);
  expect(storedRefusal(overlay)).toBeUndefined();
  expect(fs.existsSync(marker)).toBe(false);
  expect(names(checkout, 'staleAnchor')).toEqual(['src/main.ts']);
});
