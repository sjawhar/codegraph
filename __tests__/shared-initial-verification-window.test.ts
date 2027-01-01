import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_COVERAGE, DEPENDENCY_SCHEDULE } from '../src/shared/replay-dependency-schedule';
import { createReplayWork } from '../src/shared/replay-facts';
import { patchWork, UnprovedOverlayPatch } from '../src/shared/replay-patch-storage';
import { authorizedSourceScan } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';

// One test makes the overlay rename throw. A module namespace cannot be spied on.
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof fs>() }));

// With CODEGRAPH_HARNESS_FAULT set, an overlay build reports its verification
// windows to the fault harness (scripts/shared-graph/faults.cjs). The initial
// window opens before the checkout's inputs are read and closes once the build
// has staged its candidate, before late revalidation. The harness labels every
// call with the open window until an end arrives, and its census refuses a
// window that never ends. A build that throws leaves the window open.
//
// The private-swap publication window opens after late revalidation has proved
// the candidate and closes once the rename has put it in place. The harness's
// kill-pre-rename control stops a writer at that rename and requires the
// publication start to be its last receipt; its late-revalidation census
// requires the publication end.

const repo = 'github.com/example/initial-verification-window';
const hook = Symbol.for('codegraph.harness.verification-window');
const directories: string[] = [];
const realReplay = replay.replayOverlay;
const provider = 'package staged\nfunc editedTarget() {}\n';

interface Receipt {
  window: string; route: string | null; publish?: string; edge: string; databases: string[];
  /** The inode at the overlay path, and the inodes of the other SQLite files beside it. */
  overlay: number | null; staged: (number | null)[];
}
type Event = Receipt | { mark: string };

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[hook];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

// A rollback-journal base (no dependency schedule) gives the sparse patch route;
// otherwise the overlays can take the in-place WAL route.
async function createCheckout(files: Record<string, string>, rollbackJournal: boolean) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-initial-window-'));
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
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  if (rollbackJournal) {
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
  }
  return { checkout, generation };
}

const goFiles = {
  'go.mod': 'module example.com/staged\n\ngo 1.22\n',
  'reader.go': 'package staged\nfunc reader() { editedTarget() }\n',
  'background.go': 'package staged\nfunc background() {\n  absentBackground0()\n}\n',
};

// A reader open in this process makes a sync refuse (ruling 204), so each read closes at once.
function definedIn(checkout: SharedCheckout, symbol: string): string[] {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published overlay did not open (${status.state})`);
  try {
    return connection.getDb().prepare('SELECT file_path AS path FROM nodes WHERE name = ? ORDER BY file_path')
      .all(symbol).map(row => String(row.path));
  } finally { connection.close(); }
}

// The first delta stages a fresh database. The second, prepared here, is a sparse
// patch of it: a candidate that final verification may refuse.
async function prepareSparseCandidate(checkout: SharedCheckout, generation: string): Promise<void> {
  write(checkout.root, 'provider.go', provider);
  write(checkout.root, 'established.go', 'package staged\nfunc absentBackground0() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'editedTarget')).toEqual(['provider.go']);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
}

// SQLite files under a directory, known by their header rather than by their names.
function databases(directory: string): string[] {
  const header = Buffer.from('SQLite format 3\0', 'latin1');
  const found: string[] = [];
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile()) continue;
      const bytes = Buffer.alloc(header.length);
      try {
        const fd = fs.openSync(file, 'r');
        try {
          if (fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && bytes.equals(header)) found.push(file);
        } finally { fs.closeSync(fd); }
      } catch { /* A file removed during the walk holds no candidate. */ }
    }
  };
  walk(directory);
  return found.sort();
}

const inode = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.ino ?? null;

// Records each window receipt with the SQLite files beside the overlay at that moment.
function record(checkout: SharedCheckout, react?: (receipt: Receipt) => void): Event[] {
  const events: Event[] = [];
  const overlay = overlayPath(checkout);
  const local = path.dirname(overlay);
  vi.stubEnv('CODEGRAPH_HARNESS_FAULT', '{}');
  (globalThis as Record<symbol, unknown>)[hook] = (receipt: Receipt) => {
    const found = databases(local);
    const event = { window: receipt.window, route: receipt.route, publish: receipt.publish, edge: receipt.edge,
      databases: found, overlay: inode(overlay), staged: found.filter(file => file !== overlay).map(inode) };
    events.push(event);
    react?.(event);
  };
  return events;
}

const receipts = (events: Event[]): Receipt[] => events.filter((event): event is Receipt => 'edge' in event);
const initial = (events: Event[]) => receipts(events).filter(event => event.window === 'initial-verification');
const edges = (events: Event[]) => initial(events).map(event => event.edge);
const lateStarts = (events: Event[], route: string) => receipts(events)
  .filter(event => event.window === 'late-revalidation' && event.route === route && event.edge === 'start');

function refuseFirst(route: string): { react: (receipt: Receipt) => void; refusals: () => number } {
  let refusals = 0;
  return {
    refusals: () => refusals,
    react: receipt => {
      if (refusals === 0 && receipt.window === 'late-revalidation' && receipt.route === route && receipt.edge === 'start') {
        refusals++;
        throw new UnprovedOverlayPatch('refused by the test');
      }
    },
  };
}

// Each initial window closes after its build staged a SQLite database that was not
// there when the window opened (or, with `mark`, after the test's replay returned),
// and before the next late revalidation starts.
function expectClosedAfterEachBuild(events: Event[], evidence: 'database' | 'mark'): void {
  const windows = initial(events);
  expect(windows.length % 2).toBe(0);
  for (let index = 0; index < windows.length; index += 2) {
    const [start, end] = [windows[index]!, windows[index + 1]!];
    expect([start.edge, end.edge]).toEqual(['start', 'end']);
    const [opened, closed] = [events.indexOf(start), events.indexOf(end)];
    if (evidence === 'database') {
      expect(end.databases.filter(file => !start.databases.includes(file)),
        'the window closed before its build staged a database').not.toEqual([]);
    } else {
      expect(events.slice(opened, closed).some(event => 'mark' in event), 'the window closed before its replay returned')
        .toBe(true);
    }
    const late = events.findIndex((event, at) => at > opened && 'edge' in event &&
      event.window === 'late-revalidation' && event.edge === 'start');
    if (late >= 0) expect(closed).toBeLessThan(late);
  }
}

test.runIf(process.platform === 'linux')('an init closes initial verification once, after staging the first overlay', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  const events = record(checkout);
  expect(await initShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'reader')).toEqual(['reader.go']);
  expect(edges(events)).toEqual(['start', 'end']);
  expectClosedAfterEachBuild(events, 'database');
}, 240_000);

test.runIf(process.platform === 'linux')('a sync that builds an overlay closes initial verification once, after staging it', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  const events = record(checkout);
  write(checkout.root, 'provider.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'editedTarget')).toEqual(['provider.go']);
  expect(lateStarts(events, 'private-swap')).toHaveLength(1);
  expect(edges(events)).toEqual(['start', 'end']);
  expectClosedAfterEachBuild(events, 'database');
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose final verification refuses the sparse candidate closes each window after its stage', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  await prepareSparseCandidate(checkout, generation);
  const refusal = refuseFirst('private-swap');
  const events = record(checkout, refusal.react);
  expect(await syncShared(checkout)).toBe(generation);
  expect(refusal.refusals()).toBe(1);
  expect(definedIn(checkout, 'editedTarget')).toEqual(['replacement.go']);
  const lates = lateStarts(events, 'private-swap');
  expect(lates).toHaveLength(2);
  expect(edges(events)).toEqual(['start', 'end', 'start', 'end']);
  expectClosedAfterEachBuild(events, 'database');
  // The exact replay verifies again only after the refused candidate.
  expect(events.indexOf(initial(events)[2]!)).toBeGreaterThan(events.indexOf(lates[0]!));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose build throws leaves initial verification open', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  const events = record(checkout);
  const build = vi.spyOn(replay, 'replayOverlay').mockRejectedValueOnce(new Error('build failed in the test'));
  write(checkout.root, 'provider.go', provider);
  await expect(syncShared(checkout)).rejects.toThrow('build failed in the test');
  expect(build).toHaveBeenCalledTimes(1);
  expect(edges(events)).toEqual(['start']);
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose exact replay throws after a refused candidate leaves the second window open', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  await prepareSparseCandidate(checkout, generation);
  const refusal = refuseFirst('private-swap');
  const events = record(checkout, refusal.react);
  let calls = 0;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    if (++calls === 2) throw new Error('exact replay failed in the test');
    return realReplay(options);
  });
  await expect(syncShared(checkout)).rejects.toThrow('exact replay failed in the test');
  expect(refusal.refusals()).toBe(1);
  expect(calls).toBe(2);
  expect(edges(events)).toEqual(['start', 'end', 'start']);
}, 240_000);

// A WAL overlay whose next sync takes the in-place route with a patch the test supplies.
async function walCheckout() {
  const { checkout, generation } = await createCheckout({ 'base.go': 'package fixture\nfunc baseSymbol() {}\n' }, false);
  expect(await initShared(checkout)).toBe(generation);
  const stage = vi.spyOn(replay, 'replayOverlay').mockImplementationOnce(async options => {
    const result = await realReplay({ ...options, forceExactReplay: true, publicationPageSize: 8192 });
    const { db } = createDatabase(result.stageDbPath);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS ${DEPENDENCY_COVERAGE} (version INTEGER PRIMARY KEY);
        INSERT OR IGNORE INTO ${DEPENDENCY_COVERAGE}(version) VALUES (1)`);
    } finally { db.close(); }
    return result;
  });
  write(checkout.root, 'provider.go', 'package fixture\nfunc oldProvider() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  write(checkout.root, 'provider.go', 'package fixture\nfunc newProvider() {}\n');
  const rename = (db: SqliteDatabase) => {
    expect(db.prepare("UPDATE main.nodes SET name = 'newProvider', qualified_name = 'newProvider' " +
      "WHERE file_path = 'provider.go' AND kind = 'function'").run().changes).toBe(1);
  };
  const patch = (events: Event[], validate: (db: SqliteDatabase) => void = () => {}) => {
    stage.mockImplementationOnce(async options => {
      const scan = authorizedSourceScan(options.checkoutRoot, options.verificationInputs);
      if (!scan || !options.discovery) throw new Error('Missing authorized discovery for the patch fixture');
      events.push({ mark: 'patch replayed' });
      return {
        changedPaths: [...options.discovery.paths], sourcePaths: scan.paths,
        stageDbPath: path.join(options.workArea, 'unused.db'), witnesses: [],
        referenceReuse: { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 },
        referenceWrites: { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 },
        replayWork: createReplayWork(false, false),
        publication: { kind: 'patched', apply: rename, validate, discardSnapshots() {}, work: patchWork(0) },
      } as unknown as replay.OverlayReplay;
    });
  };
  return { checkout, generation, stage, patch };
}

test.runIf(process.platform === 'linux')('a sync that patches the WAL overlay closes initial verification before its revalidation', async () => {
  const { checkout, generation, patch } = await walCheckout();
  const events = record(checkout);
  patch(events);
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'newProvider')).toEqual(['provider.go']);
  expect(lateStarts(events, 'wal')).toHaveLength(1);
  expect(edges(events)).toEqual(['start', 'end']);
  expectClosedAfterEachBuild(events, 'mark');
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose WAL patch is refused verifies again around the exact replay', async () => {
  const { checkout, generation, stage, patch } = await walCheckout();
  const events = record(checkout);
  patch(events, () => { throw new UnprovedOverlayPatch('refused by the test'); });
  stage.mockImplementationOnce(async options => {
    const result = await realReplay(options);
    events.push({ mark: 'exact replay returned' });
    return result;
  });
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'newProvider')).toEqual(['provider.go']);
  const [wal] = lateStarts(events, 'wal');
  expect(wal).toBeDefined();
  expect(lateStarts(events, 'private-swap')).toHaveLength(1);
  expect(edges(events)).toEqual(['start', 'end', 'start', 'end']);
  expectClosedAfterEachBuild(events, 'mark');
  expect(events.indexOf(initial(events)[2]!)).toBeGreaterThan(events.indexOf(wal!));
}, 240_000);

const label = (event: Receipt) => `${event.window}/${event.route}/${event.publish}/${event.edge}`;
const publications = (events: Event[]) => receipts(events).filter(event => event.window === 'publication');

// A private-swap publication is reported once, right after the late revalidation
// that proved its candidate, with the same route and step. It opens while the
// overlay path still holds the predecessor (`before`, null for none) and the
// candidate is still staged beside it, and closes once the rename has put that
// candidate (`after`, the overlay the command leaves) in place. Nothing follows it.
function expectPublishedByRename(events: Event[], before: number | null, after: number | null): void {
  expect(after).not.toBeNull();
  expect(after).not.toBe(before);
  const verified = receipts(events).filter(event => event.window !== 'initial-verification');
  expect(verified.slice(-4).map(label)).toEqual([
    'late-revalidation/private-swap/rename/start', 'late-revalidation/private-swap/rename/end',
    'publication/private-swap/rename/start', 'publication/private-swap/rename/end',
  ]);
  const [start, end, ...more] = publications(events);
  expect(more, 'the publication was reported more than once').toEqual([]);
  expect(start!.overlay, 'the publication opened after the rename').toBe(before);
  expect(start!.staged, 'the published overlay was not staged when the publication opened').toContain(after);
  expect(end!.overlay, 'the publication closed before the rename').toBe(after);
  expect(events.at(-1)).toBe(end);
}

test.runIf(process.platform === 'linux')('an init reports its private-swap publication once, around the rename', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  const overlay = overlayPath(checkout);
  expect(inode(overlay)).toBeNull();
  const events = record(checkout);
  expect(await initShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'reader')).toEqual(['reader.go']);
  expectPublishedByRename(events, null, inode(overlay));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync that replaces the overlay reports its private-swap publication once, around the rename', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  const predecessor = inode(overlay);
  expect(predecessor).not.toBeNull();
  const events = record(checkout);
  write(checkout.root, 'provider.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'editedTarget')).toEqual(['provider.go']);
  expectPublishedByRename(events, predecessor, inode(overlay));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose final verification refuses the sparse candidate reports one publication, of its replacement', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  await prepareSparseCandidate(checkout, generation);
  const overlay = overlayPath(checkout);
  const predecessor = inode(overlay);
  const refusal = refuseFirst('private-swap');
  const events = record(checkout, refusal.react);
  expect(await syncShared(checkout)).toBe(generation);
  expect(refusal.refusals()).toBe(1);
  expect(definedIn(checkout, 'editedTarget')).toEqual(['replacement.go']);
  expect(lateStarts(events, 'private-swap')).toHaveLength(2);
  expectPublishedByRename(events, predecessor, inode(overlay));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose WAL patch is refused reports the private-swap publication of its exact replay once', async () => {
  const { checkout, generation, patch } = await walCheckout();
  const overlay = overlayPath(checkout);
  const predecessor = inode(overlay);
  const events = record(checkout);
  // The exact replay after the refusal is the real one.
  patch(events, () => { throw new UnprovedOverlayPatch('refused by the test'); });
  expect(await syncShared(checkout)).toBe(generation);
  expect(definedIn(checkout, 'newProvider')).toEqual(['provider.go']);
  expect(lateStarts(events, 'wal')).toHaveLength(1);
  expectPublishedByRename(events, predecessor, inode(overlay));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync whose private rename throws reports the publication start and no end', async () => {
  const { checkout, generation } = await createCheckout(goFiles, true);
  expect(await initShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  const predecessor = inode(overlay);
  const events = record(checkout);
  const rename = fs.renameSync;
  let failures = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (failures === 0 && path.basename(String(to)) === path.basename(overlay)) {
      failures++;
      events.push({ mark: 'rename failed' });
      throw new Error('rename failed in the test');
    }
    return rename(from, to);
  });
  write(checkout.root, 'provider.go', provider);
  await expect(syncShared(checkout)).rejects.toThrow('rename failed in the test');
  expect(failures).toBe(1);
  expect(inode(overlay)).toBe(predecessor);
  const published = publications(events);
  expect(published.map(label)).toEqual(['publication/private-swap/rename/start']);
  expect(events.indexOf(published[0]!)).toBeLessThan(events.findIndex(event => 'mark' in event));
}, 240_000);
