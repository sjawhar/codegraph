// TaxClassify's `:55` feed-route case (INFRA-6812 t2b, PR b1; d1-classify.md
// row 28): a real edit reaches the old builder's dependency feed over a
// covered prior, and no sync of this healthy chain may fail or leave on a
// §5 damage route.
//
// The route: init with one untracked, reference-free file publishes the first
// overlay through the old builder's covered route (replay.ts, the seal after
// `captureBaseSlots`): full coverage row, sealed graph tables, no bundle
// order receipt, WAL. Then `git add` of that file, with no byte change, moves
// it in source order (the scan lists tracked files before untracked ones,
// extraction/index.ts `collectGitFiles`; the input digest ignores that,
// snapshot.ts `hashEntry`), so it is outside discovery, and an edit to a
// reference-free base file takes `unaligned-prior-without-bundle-order`
// (replay-dependency-patch.ts) to the non-forced old builder. The feed's input
// proof passes there (replay-dependency-feed.ts `plan`).
//
// At f397d53a the feed's seal then fails the sync: `sealOverlayDependencySchedule`
// copies the prior's postings with a plain INSERT, and one is already there
// (`UNIQUE constraint failed: resolution_dependency_posting...`; Job
// b1p55-probe3). With that insert relaxed (scratch control b1p55-ctl1), the
// feed publishes an overlay sealed over extraction, outcomes and a
// version-only coverage table, and the next edit records
// `rebuild:damaged-prior-dependency-guard` at replay-predecessor-proof.ts
// (the graph tables' seal triggers are missing), on a healthy overlay.
//
// No fault is injected, and no route decision is stubbed: replayOverlay is
// wrapped only to read each replay's work record.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { BUNDLE_REFERENCE_ORDER_TABLES } from '../src/shared/replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import { overlayPath } from '../src/shared/store';

const repo = 'github.com/example/feed-guard-route';
const providerPath = 'changing_provider.py';
const readerPath = 'reader.py';
// A base file with no reference: an edit to it changes no reference occurrence.
const constantsPath = 'constants.py';
// Untracked at init; it sorts before reader.py, so staging it moves it in source order.
const untrackedPath = 'extra.py';
const baseFiles = {
  [providerPath]: 'def existing_action():\n    return 1\n',
  [readerPath]: 'import changing_provider\n\ndef read_provider():\n    return changing_provider.existing_action()\n',
  [constantsPath]: 'VALUE = 1\n',
};
const directories: string[] = [];

beforeEach(() => {
  Error.stackTraceLimit = 100;
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

interface CensusLine { class: string; reason: string; site: string | null; inSharedSync: boolean }

function census(directory: string): CensusLine[] {
  const file = path.join(directory, `exits-${process.pid}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as CensusLine);
}

const line = ({ class: kind, reason, site }: CensusLine) => `${kind}:${reason}@${site}`;

/** The published overlay's dependency coverage columns, bundle order receipt and journal mode. */
function overlayFacts(checkout: SharedCheckout) {
  const { db } = createDatabase(overlayPath(checkout));
  try {
    const has = (name: string) => db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
    return {
      coverage: has(DEPENDENCY_COVERAGE)
        ? (db.prepare(`PRAGMA main.table_info(${DEPENDENCY_COVERAGE})`).all() as { name: string }[]).map(row => row.name) : null,
      bundleOrderReceipt: has(BUNDLE_REFERENCE_ORDER_TABLES[3]),
      journal: db.pragma('main.journal_mode', { simple: true }) as string,
      triggers: (db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger'`).get() as { n: number }).n,
    };
  } finally { db.close(); }
}

/** One shared sync in census mode: its record, its census lines and each replay's dependency route. */
async function observedSync(checkout: SharedCheckout, directory: string, name: string) {
  const exits = path.join(directory, `${name}-census`);
  const record = path.join(directory, `${name}-record.json`);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const routes: string[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    const execution = (result.replayWork as { dependencyExecution?: { route: string; reason?: string } }).dependencyExecution;
    routes.push(execution === undefined ? 'old builder' : execution.route === 'keyed' ? 'keyed' : `fallback ${execution.reason}`);
    return result;
  });
  let error: string | undefined;
  let stack: string[] = [];
  try {
    await syncShared(checkout).catch((failure: unknown) => {
      error = failure instanceof Error ? failure.message : String(failure);
      stack = (failure instanceof Error ? failure.stack ?? '' : '').split('\n').filter(frame => frame.includes('/src/')).slice(0, 40)
        .map(frame => frame.replace(/^.*\/src\//, 'src/').replace(/\)$/, ''));
    });
  } finally {
    observed.mockRestore();
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  }
  const { route, reason } = JSON.parse(fs.readFileSync(record, 'utf8')) as { route: string | null; reason: string | null };
  return { route, reason, error, stack, routes, lines: census(exits).map(line), typed: census(exits).filter(entry => entry.class !== 'edit-shape'),
    overlay: overlayFacts(checkout) };
}

test.runIf(process.platform === 'linux')('the feed route over a covered prior: each edit syncs and records no damage', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-feed-guard-route-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(baseFiles)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  // Init publishes the first overlay with one untracked, reference-free file.
  fs.writeFileSync(path.join(root, untrackedPath), 'OTHER = 2\n');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'init-census'));
  expect(await initShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  const initial = { lines: census(path.join(directory, 'init-census')).map(line), overlay: overlayFacts(checkout) };

  // Edit 1: stage the untracked file (no byte change) and edit the reference-free base file.
  git(root, ['add', untrackedPath]);
  fs.writeFileSync(path.join(root, constantsPath), 'VALUE = 2\n');
  const first = await observedSync(checkout, directory, 'first');
  // Edit 2: the same file again, on the overlay that edit 1 published.
  fs.writeFileSync(path.join(root, constantsPath), 'VALUE = 3\n');
  const second = await observedSync(checkout, directory, 'second');
  const facts = { initial, first, second };
  console.log(`FEED55-FACTS ${JSON.stringify(facts)}`);

  // The rows reached their route: a covered, unbundled WAL prior, then the moved-path exit.
  expect(initial.overlay.coverage, 'init publishes a covered overlay').toContain('edge_closure');
  expect(initial.overlay.bundleOrderReceipt, 'init publishes no bundle order receipt').toBe(false);
  expect(initial.overlay.journal, 'init publishes a WAL overlay').toBe('wal');
  expect([first.route, first.reason, first.lines[0]], 'edit 1 takes the moved-path route').toEqual(['edit-shape-fallback',
    'unaligned-prior-without-bundle-order', expect.stringMatching(/^edit-shape:unaligned-prior-without-bundle-order@src\/shared\/replay-dependency-patch\.ts:\d+$/)]);
  // The claims: a healthy edit syncs (M5: no defect escapes), and no fault was
  // injected, so no sync of the chain leaves on a §5 damage route.
  expect(first.error, `edit 1 syncs (at ${first.stack.filter(frame => !/sqlite-adapter|replay-edge|replay-reference-groups/.test(frame))
    .slice(0, 3).join(' < ')})`).toBeUndefined();
  expect(second.error, 'edit 2 syncs').toBeUndefined();
  expect(second.typed.map(line), `edit 1: ${first.route} ${first.reason} ${first.routes.join(' then ')} ` +
    `coverage ${JSON.stringify(first.overlay.coverage)}`).toEqual([]);
  expect(first.typed.map(line)).toEqual([]);
}, 120_000);
