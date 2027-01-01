// Review probes for the ruby-flow "Code nobody reviewed" group (INFRA-6812 R9, PR b3, B3RevRFG2).
// Scratch only: never pushed to a b3 branch. The oracle of every probe is a fresh index of the same
// checkout (compareGraphs, as in shared-dependency-execution.test.ts), never a value copied from the code.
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
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/rfg2-probes';
const directories: string[] = [];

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

async function fixture(
  background: number, additional: Record<string, string>, predecessor: 'established' | 'clean',
  beforeInit?: (root: string) => void,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rfg2-probes-'));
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
  write(root, 'go.mod', 'module example.com/background\n\ngo 1.22\n');
  for (let i = 0; i < background; i++) {
    write(root, `background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`);
  }
  for (const [file, source] of Object.entries(additional)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  beforeInit?.(root);
  expect(await initShared(checkout)).toBe(generation);
  if (predecessor === 'established') {
    for (let i = 0; i < background; i++) write(root, `established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
    expect(await syncShared(checkout)).toBe(generation);
  }
  return { checkout, generation, directory };
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

const targets = (db: SqliteDatabase) => db.prepare(`SELECT target.qualified_name AS name FROM edges e
  JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
  WHERE e.kind = 'calls' AND source.qualified_name = 'Reference::add_to'`).all();

/** Parity with a fresh index of the same checkout; the flow target of both is logged first. */
async function expectFresh(root: string, published: SqliteDatabase, label: string): Promise<void> {
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true }); } finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try {
    console.log(JSON.stringify({ probe: label, publishedFlow: targets(published), freshFlow: targets(oracle) }));
    expect(targets(published), `${label}: Reference::add_to targets against a fresh index`).toEqual(targets(oracle));
    expect(graphRows(published), `${label}: published graph against a fresh index`).toEqual(graphRows(oracle));
  } finally { oracle.close(); fs.rmSync(getDatabasePath(root), { force: true }); }
}

interface DependencyExecution { route: 'keyed' | 'fallback'; donorBytes: number; reason?: string }

async function observeSync(checkout: SharedCheckout) {
  const runs: replay.OverlayReplay[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    const outcome = await syncShared(checkout).then(
      generation => ({ kind: 'ready' as const, generation }),
      (error: unknown) => ({ kind: 'refused' as const, error }),
    );
    const executions = runs.map(result => {
      const work: typeof result.replayWork & { dependencyExecution?: DependencyExecution } = result.replayWork;
      return work.dependencyExecution;
    });
    return { outcome, executions };
  } finally { resolve.mockRestore(); observed.mockRestore(); }
}

async function editAndCompare(checkout: SharedCheckout, generation: string, edit: () => void, label: string, keyed = true) {
  edit();
  const { outcome, executions } = await observeSync(checkout);
  console.log(JSON.stringify({ probe: label, outcome: outcome.kind, executions,
    error: outcome.kind === 'refused' ? String((outcome.error as Error)?.stack ?? outcome.error) : undefined }));
  if (outcome.kind === 'refused') throw outcome.error;
  if (keyed) expect(executions.at(-1), JSON.stringify(executions)).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, latest.getDb(), label); } finally { latest.close(); }
}

const FLOW = {
  'lib/reference.rb': 'class Reference\n  def add_to(table)\n    table.column(:a)\n  end\nend\n',
  'lib/tables.rb': 'class TableDefinition\n  def references(name)\n    Reference.new.add_to(self)\n  end\n\n  def column(name)\n    name\n  end\nend\n',
  'lib/guess.rb': 'class Table\n  def column(name)\n    name\n  end\nend\n',
};
const MAPPING = JSON.stringify({ extensions: { '.thor': 'ruby' } });

// P1: codegraph.json maps `.thor` to Ruby. The full pass counts that file's writes (files.language);
// the keyed planner keeps only changed paths whose detectLanguage(path), with no overrides, is Ruby
// (scoped-parameter-flow.ts:583). Arm 'rb' is the control: the pin test's shape with the mapping present.
test.runIf(process.platform === 'linux').each(['rb', 'thor'] as const)(
  'P1 a write-count edit in a file codegraph.json maps to Ruby keeps parity (.%s)', async extension => {
    const mention = `lib/mention.${extension}`;
    const { checkout, generation } = await fixture(4, { ...FLOW, [mention]: "NOTE = 'add_to'\n", 'codegraph.json': MAPPING },
      'established');
    const before = openPublished(checkout, generation);
    try {
      // Domain control: the mapped file's `add_to` counts in the base, so the flow does not stand there.
      expect(targets(before.getDb())).toEqual([{ name: 'Table::column' }]);
    } finally { before.close(); }
    await editAndCompare(checkout, generation, () => write(checkout.root, mention, "NOTE = 'unrelated'\n"), `P1 ${extension}`);
  }, 300_000);

// P1c: the same mapping; the edit adds a call into add_to from the mapped file. The keyed planner
// drops that changed ordinary call (scoped-parameter-flow.ts:646) and the file's new write.
test.runIf(process.platform === 'linux').each(['rb', 'thor'] as const)(
  'P1c a new call from a file codegraph.json maps to Ruby keeps parity (.%s)', async extension => {
    const extra = `lib/extra.${extension}`;
    const { checkout, generation } = await fixture(4, {
      ...FLOW, 'lib/mention.rb': "NOTE = 'unrelated'\n", [extra]: 'class Extra\n  def go\n  end\nend\n', 'codegraph.json': MAPPING,
    }, 'established');
    await editAndCompare(checkout, generation, () => write(checkout.root, extra,
      'class Extra\n  def go\n    Reference.new.add_to(Table.new)\n  end\nend\n'), `P1c ${extension}`);
  }, 300_000);

const LIMIT = 4 * 1024 * 1024;
// 80 bytes a line: '# ', 77 characters and a newline.
const bigRuby = (bytes: number) => `# ${'x'.repeat(77)}\n`.repeat(Math.ceil(bytes / 80));
const SIZES = [['under', LIMIT - 8192], ['over', LIMIT + 8192]] as const;

// P2a: a Ruby file over MAX_SOURCE_FILE_SIZE_BYTES is stored as its size marker with language ruby and
// reads as null. file-limits.ts:31-37 says a pass reads it as an empty file; the shared full flow pass
// reads every Ruby file with a reader that throws on null (scoped-parameter-flow.ts:594-597, :609, :618).
test.runIf(process.platform === 'linux').each(SIZES)(
  'P2a the base build and a keyed edit keep parity with a Ruby file %s the source limit', async (label, bytes) => {
    expect(Buffer.byteLength(bigRuby(bytes)) > LIMIT).toBe(label === 'over');
    const { checkout, generation } = await fixture(4, {
      ...FLOW, 'lib/mention.rb': "NOTE = 'add_to'\n", 'lib/big.rb': bigRuby(bytes),
    }, 'clean');
    await editAndCompare(checkout, generation, () => write(checkout.root, 'lib/mention.rb', "NOTE = 'unrelated'\n"), `P2a ${label}`);
  }, 600_000);

// P2b: the base has a small lib/big.rb; the edit grows it past the limit. The keyed planner reads a
// changed Ruby file that the index stores with isFlowFile true (scoped-parameter-flow.ts:617-618).
// Route is not asserted: b1's contract is parity without a throw, keyed where the passes allow.
test.runIf(process.platform === 'linux').each(SIZES)(
  'P2b a sync that grows a Ruby file %s the source limit does not throw and keeps parity', async (label, bytes) => {
    expect(Buffer.byteLength(bigRuby(bytes)) > LIMIT).toBe(label === 'over');
    const { checkout, generation } = await fixture(4, {
      ...FLOW, 'lib/mention.rb': "NOTE = 'unrelated'\n", 'lib/big.rb': '# small\n',
    }, 'established');
    await editAndCompare(checkout, generation, () => write(checkout.root, 'lib/big.rb', bigRuby(bytes)), `P2b ${label}`, false);
  }, 600_000);

// P2c: an exact replay in a Ruby checkout now plans flow with the shared full planner
// (413739d0, replay.ts sharedFlowCapture). An oversized Ruby file only in the checkout makes that
// planner throw; resolveParameterFlows swallows the error outside the base build (index.ts:4277-4280),
// so the overlay would keep no flow at all. Forced exact replay at init, as the D2 test does.
test.runIf(process.platform === 'linux').each(SIZES)(
  'P2c a forced exact replay with a checkout-only Ruby file %s the source limit keeps parity', async (label, bytes) => {
    expect(Buffer.byteLength(bigRuby(bytes)) > LIMIT).toBe(label === 'over');
    const runs: replay.OverlayReplay[] = [];
    const original = replay.replayOverlay;
    const forced = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, forceExactReplay: true, measureReplayWork: true });
      runs.push(result);
      return result;
    });
    const { checkout, generation } = await fixture(4, { ...FLOW, 'lib/mention.rb': "NOTE = 'unrelated'\n" }, 'clean',
      root => write(root, 'lib/big.rb', bigRuby(bytes))).finally(() => forced.mockRestore());
    expect(runs).toHaveLength(1);
    const exact = openPublished(checkout, generation);
    try { await expectFresh(checkout.root, exact.getDb(), `P2c ${label}`); } finally { exact.close(); }
  }, 600_000);

// P3 (RF-M1): an overlay an older engine published records `overlay_unordered_reason`
// (UNORDERED_PREDECESSOR_KEY, replay-predecessor-proof.ts:30). After 413739d0 no writer records it,
// so it marks an older receipt format: ruling 136 §5 rebuilds (IncompatibleOrDamaged). Today
// replay-predecessor-proof.ts:61 raises requirePatch, an edit-shape exit, which strict mode throws.
// Arm 'none' is the control: the same edit on the same overlay without the marker.
test.runIf(process.platform === 'linux').each(['none', 'marker'] as const)(
  'P3 an overlay with an older engine\'s unordered marker is rebuilt, not an edit-shape exit (%s)', async arm => {
    const { checkout, generation } = await fixture(4, { ...FLOW, 'lib/mention.rb': "NOTE = 'add_to'\n" }, 'established');
    if (arm === 'marker') {
      const overlay = overlayPath(checkout);
      const mode = fs.statSync(overlay).mode & 0o777;
      fs.chmodSync(overlay, mode | 0o200);
      try {
        const db = createDatabase(overlay).db;
        try {
          db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)')
            .run('overlay_unordered_reason', 'unsupported-ruby-reference-order', Date.now());
        } finally { db.close(); }
      } finally { fs.chmodSync(overlay, mode); }
    }
    await editAndCompare(checkout, generation, () => write(checkout.root, 'lib/mention.rb', "NOTE = 'unrelated'\n"),
      `P3 ${arm}`, arm === 'none');
  }, 300_000);
