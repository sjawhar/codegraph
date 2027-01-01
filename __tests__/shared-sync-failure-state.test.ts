/**
 * INFRA-6812 F2 (L9F2): a shared sync that fails with an error no sink typed. On Legion at P0
 * (d31d5406) census edits 11778 and 11821 exited 1 with the sync record's route and reason both
 * null, and the checkout's readers then refused ("verification did not finish", `status` read as
 * uninitialized) until a sync finished. Such an error is a defect and still propagates unchanged
 * (M5), but the record now names a typed failure (`failed`, `defect:<name>`), and the sync puts
 * back the refusal sidecar it found, so readers see the previous generation as they did before it.
 * The fixture and parity helpers are copies of those in shared-keyed-predecessor.test.ts.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import * as init from '../src/shared/init';
import { initShared, syncShared } from '../src/shared/init';
import { openSharedIndex, overlayPath, readRefusalMarker, refusalMarkerPath, SharedIndexError } from '../src/shared/store';

const repo = 'github.com/example/sync-failure-state';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const directories: string[] = [];
const linuxTest = test.runIf(process.platform === 'linux');

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

/** A shared checkout with an established keyed predecessor (a copy of shared-keyed-predecessor.test.ts's fixture). */
async function fixture(background: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-failure-state-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, 'reader.py', reader);
  write(root, providerPath, provider);
  write(root, 'go.mod', 'module example.com/background\n\ngo 1.22\n');
  for (let i = 0; i < background; i++) {
    write(root, `background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`);
  }
  git(root, ['add', '-A', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  for (let i = 0; i < background; i++) write(root, `established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
  expect(await syncShared(checkout)).toBe(generation);
  return { checkout, generation, directory, root };
}

/** Make `name` of `owner` throw `error` on the first call whose stack matches `caller` (shared-keyed-route-exits.test.ts). */
function injectAt<T extends object>(owner: T, name: string, caller: RegExp, error: unknown): { fired: number } {
  const state = { fired: 0 };
  const original = (owner as Record<string, (...args: unknown[]) => unknown>)[name]!;
  vi.spyOn(owner as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (state.fired === 0 && caller.test(new Error().stack ?? '')) {
      state.fired++;
      throw error;
    }
    return original.apply(this, args);
  });
  return state;
}

function readRecord(file: string): { route: string | null; reason: string | null; complete?: boolean } {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** What a fresh reader of the checkout gets: its state, generation and refusal, and whether it opened. */
function readerView(checkout: SharedCheckout) {
  const { connection, status } = openSharedIndex(checkout);
  connection?.close();
  return { opened: connection !== null, state: status.state, generation: status.generation, refusal: status.refusal ?? null };
}

function overlayFingerprint(checkout: SharedCheckout) {
  const filename = overlayPath(checkout);
  return { inode: fs.statSync(filename).ino, sha256: crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex') };
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !(omit as string[]).includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

/** Parity: the published graph equals a fresh standalone index of a copy of the same working tree. */
async function expectFreshParity(checkout: SharedCheckout, generation: string, directory: string, label: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  let actual: ReturnType<typeof graphRows>;
  try { actual = graphRows(connection.getDb()); } finally { connection.close(); }
  const freshRoot = fs.mkdtempSync(path.join(directory, 'fresh-'));
  fs.rmSync(freshRoot, { recursive: true });
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
  const tracked = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter(file => !file.split(path.sep).some(part => part === '.git' || part === '.codegraph'));
  const current = new Set(tracked(checkout.root));
  for (const file of tracked(freshRoot)) if (!current.has(file)) fs.rmSync(path.join(freshRoot, file));
  for (const file of current) {
    fs.mkdirSync(path.dirname(path.join(freshRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(checkout.root, file), path.join(freshRoot, file));
  }
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  try { expect(actual, `${label}: published graph against a fresh index`).toEqual(graphRows(oracle)); }
  finally { oracle.close(); }
}

linuxTest('a defect in the keyed route records a typed failure, leaves the overlay and its readers as before, and the next sync is keyed and fresh', async () => {
  const { checkout, generation, directory, root } = await fixture(4);
  const overlay = overlayPath(checkout);
  write(root, providerPath, withCall);
  // Before the sync: the edit is in the tree and the published overlay is the predecessor's.
  const readersBefore = readerView(checkout);
  const overlayBefore = overlayFingerprint(checkout);
  expect(readersBefore, 'the control: the predecessor opens before the sync').toMatchObject({ opened: true, generation });
  expect(readRefusalMarker(overlay)).toBeNull();

  const failedRecord = path.join(directory, 'record-failed.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', failedRecord);
  const defect = new TypeError('injected keyed-route defect');
  const injected = injectAt(ReferenceResolver.prototype, 'runHarnessWholeGraphSynthesis', /tryDependencyPatch/, defect);
  // M5: the defect still propagates unchanged, the same object.
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired, 'the defect was thrown inside the keyed route').toBe(1);
  // (a) The record names a typed failure, never a null route and reason.
  // Soft, so a tree without the fix reports (a) and (b) both.
  expect.soft(readRecord(failedRecord)).toMatchObject({ route: 'failed', reason: 'defect-TypeError', complete: true });
  // (b) The overlay is the predecessor's, and its readers see it as they did before the sync.
  expect.soft(overlayFingerprint(checkout), 'the failed sync published nothing').toEqual(overlayBefore);
  expect.soft(readRefusalMarker(overlay), 'no pending record is left behind').toBeNull();
  expect(readerView(checkout), 'readers see the previous generation as before the sync').toEqual(readersBefore);

  vi.restoreAllMocks();
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const nextRecord = path.join(directory, 'record-next.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', nextRecord);
  expect(await syncShared(checkout)).toBe(generation);
  expect(readRecord(nextRecord)).toMatchObject({ route: 'keyed', reason: null, complete: true });
  await expectFreshParity(checkout, generation, directory, 'after the failed sync');
}, 120_000);

linuxTest('a defect puts back a concrete refusal the sync found, not the pending record', async () => {
  const { checkout, generation, directory, root } = await fixture(0);
  const overlay = overlayPath(checkout);
  write(root, providerPath, withCall);
  // A concrete refusal stored by an earlier sync (the sidecar form persistRefusal writes).
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const concrete = JSON.stringify({ generation, head, reason: 'an earlier refusal' });
  fs.writeFileSync(refusalMarkerPath(overlay), concrete, { mode: 0o600 });
  expect(readRefusalMarker(overlay)).toMatchObject({ pending: false, reason: 'an earlier refusal' });
  const readersBefore = readerView(checkout);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', path.join(directory, 'record.json'));
  const defect = new TypeError('injected keyed-route defect');
  const injected = injectAt(ReferenceResolver.prototype, 'runHarnessWholeGraphSynthesis', /tryDependencyPatch/, defect);
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired).toBe(1);
  expect(fs.readFileSync(refusalMarkerPath(overlay), 'utf8')).toBe(concrete);
  expect(readerView(checkout)).toEqual(readersBefore);
}, 120_000);

test('syncFailureReason gives a typed code for each kind of untyped error, never its message', () => {
  const sqlite = Object.assign(new Error('too many SQL variables near a checkout path'), { code: 'ERR_SQLITE_ERROR', errcode: 1 });
  const rows: [unknown, string][] = [
    [new TypeError('x of a/checkout/path'), 'defect-TypeError'],
    [new RangeError('Maximum call stack size exceeded'), 'defect-RangeError'],
    [new Error('plain'), 'defect-Error'],
    [sqlite, 'defect-Error-sqlite-1'],
    [new SharedIndexError('needs-rebase', 'input read src/a.ts'), 'shared-index-needs-rebase'],
    [Object.assign(new Error('x'), { name: 'Odd name: with/colon' }), 'defect-Odd_name__with_colon'],
    ['a string', 'defect-non-error'],
  ];
  for (const [error, expected] of rows) {
    const reason = init.syncFailureReason(error);
    expect(reason).toBe(expected);
    expect(reason, 'a code the timed-run gate reads').toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  }
});
