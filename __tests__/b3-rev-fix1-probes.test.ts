// Scratch probes of B3RevFix1 (INFRA-6812 R9, PR b3 review of fixes 3185779e and f413f9e7). Never for landing.
// The harness is the 4.3 exact-rebuild test of shared-framework-replay.test.ts at f413f9e7, copied, with
// new arms and one more reading: whether the rebuilt overlay sealed the edge order receipt (fix D's claim).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { ReferenceResolver } from '../src/resolution';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function orderedPayload(db: SqliteDatabase, table: 'edges' | 'unresolved_refs') {
  const order = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const schema = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(order) ? 'temp'
    : db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(order) ? 'main' : undefined;
  const join = schema ? `LEFT JOIN ${schema}.${order} o ON o.id = r.id` : '';
  const position = schema ? 'o.ordinal' : 'abs(r.id)';
  return db.prepare(`SELECT r.*, ${position} AS ordinal FROM ${table} r ${join} ORDER BY ordinal`).all()
    .map(({ id: _id, ordinal, ...payload }) => {
      expect(ordinal, `${table} order for ${JSON.stringify(payload)}`).toBeTypeOf('number');
      return payload;
    });
}

async function sharedFixture(files: Record<string, string>) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-b3revfix1-'));
  temporary.push(workArea);
  const root = path.join(workArea, 'checkout');
  const store = path.join(workArea, 'store');
  const config = path.join(workArea, 'config');
  const repo = 'github.com/example/b3revfix1';
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { root, checkout, generation };
}

const SEALED_RECEIPTS = ['overlay_reference_order_receipt', 'resolution_dependency_schedule_coverage', 'resolution_dependency_seal'];
const nextjsSite = {
  'web/package.json': '{"name":"web","dependencies":{"next":"14.0.0"}}', 'web/index.ts': 'export const web = 1;\n',
  'docs/package.json': '{"name":"docs"}', 'docs/app/api/ping/route.ts': 'export async function GET() { return 1; }\n',
  'other.ts': 'export function other(): number { return 1; }\n',
};
const plainSetupPy = "from setuptools import setup\nsetup(name='app')\n";
const djangoSetupPy = "from setuptools import setup\nsetup(name='app', install_requires=['django'])\n";
const djangoFiles = {
  'setup.py': plainSetupPy, 'models/article.py': 'class Article:\n    pass\n', 'lib/article.py': 'class Article:\n    pass\n',
  'app/views.py': 'def show():\n    return Article()\n', 'app/other.py': 'def other():\n    return 1\n',
};
const manyModules = Object.fromEntries(Array.from({ length: 40 }, (_, i) =>
  [`pkg/m${i}.py`, `def f${i}():\n    return Article()\n`]));
const probeFacts = (db: SqliteDatabase, file: string) => ({
  nodes: db.prepare('SELECT kind, name, qualified_name FROM nodes WHERE file_path = ? ORDER BY id').all(file),
  edges: db.prepare(`SELECT s.name AS source, t.name AS target, t.file_path AS targetFile, e.kind AS kind FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.file_path = ? ORDER BY 1, 2, 3, 4`).all(file),
  refs: db.prepare(`SELECT reference_name AS name, reference_kind AS kind, status FROM unresolved_refs
    WHERE file_path = ? ORDER BY reference_name, reference_kind`).all(file),
});

interface Arm {
  arm: string; files: Record<string, string>; keyed: Record<string, string>; rebuilt: Record<string, string>;
  next: Record<string, string>; probe: string; frameworksChange: boolean;
  /** The rebuilt edit makes the checkout equal to the base in every indexed file. */
  sameAsBase?: boolean;
  /** Do not stop at the rebuild's receipts: show the next edit's route and parity. */
  diagnose?: boolean;
  /** Files the next edit deletes. */
  nextRemoves?: string[];
}

test.runIf(process.platform === 'linux').each<Arm>([
  {
    // Control arm: the author's 'an ordinary edit', unchanged.
    arm: 'an ordinary edit', frameworksChange: false, probe: 'web/index.ts',
    files: nextjsSite,
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'web/index.ts': 'export const web = 1;\nexport function page(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // D on a checkout with synthesized edges: the base already has const-alias synthesis edges
    // (bridge -> handler); the rebuild and the next edit are those of 'an ordinary edit'.
    arm: 'a synthesized edge in the base', frameworksChange: false, probe: 'web/index.ts',
    files: { ...nextjsSite, 'target.ts': 'export function handler(): number { return 1; }\n',
      'bridge.ts': "import { handler } from './target';\nexport const bridge = handler;\n" },
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'web/index.ts': 'export const web = 1;\nexport function page(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // The rebuilt edit adds a synthesized edge: target.ts gains handler, so bridge -> handler appears.
    arm: 'a rebuild that adds a synthesized edge', frameworksChange: false, probe: 'bridge.ts',
    files: { ...nextjsSite, 'target.ts': 'export function spare(): number { return 1; }\n',
      'bridge.ts': "import { handler } from './target';\nexport const bridge = handler;\n" },
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'target.ts': 'export function spare(): number { return 1; }\nexport function handler(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    arm: 'a synthesized edge in the base, next edit (diagnose)', frameworksChange: false, probe: 'web/index.ts', diagnose: true,
    files: { ...nextjsSite, 'target.ts': 'export function handler(): number { return 1; }\n',
      'bridge.ts': "import { handler } from './target';\nexport const bridge = handler;\n" },
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'web/index.ts': 'export const web = 1;\nexport function page(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // F when many files change extraction signature: Django's extract re-extracts 45 unchanged .py files.
    arm: 'many signature changes (Django, 45 .py files)', frameworksChange: true, probe: 'app/views.py',
    files: { ...djangoFiles, ...manyModules },
    keyed: { 'app/other.py': 'def other():\n    return 2\n' },
    rebuilt: { 'setup.py': djangoSetupPy },
    next: { 'setup.py': plainSetupPy },
  },
  {
    // F's removed early return with no change at all: the rebuilt edit reverts the keyed edit, so the
    // exact replay has no added, changed or re-signed file against the base (Next.js checkout).
    arm: 'a rebuild back to the base (Next.js)', frameworksChange: false, probe: 'other.ts', sameAsBase: true,
    files: nextjsSite,
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'other.ts': nextjsSite['other.ts'] },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // fwseal concern 2 with a resolver-only framework whose language has no keyed exit at b3's head: the
    // vue resolver has no extract (nuxt's is not detected), and it is detected from the file list (a .vue
    // file), not from package.json. With vue, `defineProps()` in an unchanged .ts file resolves (a compiler
    // macro); without it the call fails. The rebuilt edit adds App.vue, the next edit deletes it: only the
    // selection's framework-set key, read from the rebuilt overlay's recorded set, re-resolves comp.ts.
    arm: 'a resolver-only framework (Vue macros)', frameworksChange: true, probe: 'src/comp.ts',
    files: { 'src/comp.ts': 'export function setup() {\n  return defineProps();\n}\n',
      'src/other.ts': 'export function other(): number { return 1; }\n' },
    keyed: { 'src/other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/App.vue': '<template>\n  <div></div>\n</template>\n' },
    next: {}, nextRemoves: ['src/App.vue'],
  },
  {
    arm: 'a resolver-only framework (Vue macro, decoy)', frameworksChange: true, probe: 'src/comp.ts',
    files: { 'src/comp.ts': 'export function setup() {\n  return defineProps();\n}\n', 'src/lib/macros.ts': 'export function defineProps(): number { return 1; }\n', 'src/other.ts': 'export function other(): number { return 1; }\n' },
    keyed: { 'src/other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/App.vue': '<template>\n  <div></div>\n</template>\n' },
    next: {}, nextRemoves: ['src/App.vue'],
  },
  {
    arm: 'a resolver-only framework (Vue macro, imported decoy)', frameworksChange: true, probe: 'src/comp.ts',
    files: { 'src/comp.ts': "import { defineProps } from './lib/macros';\nexport function setup() {\n  return defineProps();\n}\n", 'src/lib/macros.ts': 'export function defineProps(): number { return 1; }\n', 'src/other.ts': 'export function other(): number { return 1; }\n' },
    keyed: { 'src/other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/App.vue': '<template>\n  <div></div>\n</template>\n' },
    next: {}, nextRemoves: ['src/App.vue'],
  },
  {
    arm: 'a resolver-only framework (Vue auto-import, decoy)', frameworksChange: true, probe: 'src/comp.ts',
    files: { 'src/comp.ts': 'export function setup() {\n  return useState();\n}\n', 'src/lib/state.ts': 'export function useState(): number { return 1; }\n', 'src/other.ts': 'export function other(): number { return 1; }\n' },
    keyed: { 'src/other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/App.vue': '<template>\n  <div></div>\n</template>\n' },
    next: {}, nextRemoves: ['src/App.vue'],
  },
  {
    // fwseal concern 2: a resolver-only framework (swiftui has no extract, so frameworkChangeFiles
    // re-extracts nothing). Its detection reads an indexed source (`import SwiftUI` in a .swift file).
    // Two classes are named Article; swiftui's resolve prefers the one under /Models/. The rebuilt edit
    // adds swiftui, the next edit takes it out again: only the selection's framework-set key, read from
    // the rebuilt overlay's recorded set, re-resolves Show.swift's unchanged call.
    arm: 'a resolver-only framework (SwiftUI)', frameworksChange: true, probe: 'Sources/Views/Show.swift',
    files: {
      'Sources/Models/Article.swift': 'class Article {}\n', 'Sources/Lib/Article.swift': 'class Article {}\n',
      'Sources/Views/Show.swift': 'func show() -> Article {\n    return Article()\n}\n',
      'Sources/App.swift': 'import Foundation\n', 'Sources/Other.swift': 'func other() -> Int {\n    return 1\n}\n',
    },
    keyed: { 'Sources/Other.swift': 'func other() -> Int {\n    return 2\n}\n' },
    rebuilt: { 'Sources/App.swift': 'import SwiftUI\n' },
    next: { 'Sources/App.swift': 'import Foundation\n' },
  },
])('probe 4.3: an exact rebuild of $arm', async ({ files, keyed, rebuilt, next, probe, frameworksChange, sameAsBase, diagnose, nextRemoves = [] }) => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const { root, checkout } = await sharedFixture(files);
  const original = replay.replayOverlay;
  let exact = false;
  const runs: { route?: string; reason?: string; prior: boolean }[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true,
      ...(exact ? { forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' } : {}) });
    const execution = result.replayWork.dependencyExecution;
    runs.push({ route: execution?.route, reason: execution?.reason, prior: options.previousOverlayPath !== undefined });
    return result;
  });
  const resolveOne = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  const sync = async (edit: Record<string, string>, force = false, removes: string[] = []) => {
    for (const file of removes) fs.rmSync(path.join(root, file));
    for (const [file, source] of Object.entries(edit)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source);
    }
    exact = force;
    const from = runs.length;
    const calls = resolveOne.mock.calls.length;
    const outcome = await syncShared(checkout).then(
      published => ({ kind: 'ready', published }),
      (error: unknown) => ({ kind: 'refused', error: error instanceof Error ? error.message : String(error) }));
    return { outcome, runs: runs.slice(from), attempts: resolveOne.mock.calls.length - calls };
  };
  const read = (label: string) => {
    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`${label}: the shared index did not open (${status.state}: ${status.refusal ?? ''})`);
    try {
      const db = connection.getDb();
      const metadata = (schema: string, key: string) =>
        db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key = ?`).get(key)?.value ?? null;
      const table = (name: string) => !!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name);
      return {
        receipts: db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (${SEALED_RECEIPTS.map(() => '?').join(', ')})
          ORDER BY name`).all(...SEALED_RECEIPTS).map(row => row.name as string),
        edgeOrder: table('overlay_edge_order_receipt'),
        baseEdgeOrder: table('overlay_base_edge_order'),
        localEdges: table('edges') ? db.prepare('SELECT count(*) AS n FROM main.edges WHERE id > 0').get().n : null,
        recordedReason: metadata('main', 'overlay_unordered_reason'),
        frameworks: metadata('main', 'resolver_frameworks_at_index'),
        baseFrameworks: metadata('base', 'resolver_frameworks_at_index'),
        probe: probeFacts(db, probe),
      };
    } finally { connection.close(); }
  };
  const parity = async (label: string, context: string) => {
    const fresh = path.join(path.dirname(root), `fresh-${label}`);
    git(path.dirname(root), ['clone', '-q', '--no-hardlinks', root, fresh]);
    for (const file of Object.keys({ ...files, ...keyed, ...rebuilt, ...next })) {
      if (!fs.existsSync(path.join(root, file))) { fs.rmSync(path.join(fresh, file), { force: true }); continue; }
      fs.mkdirSync(path.dirname(path.join(fresh, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(fresh, file));
    }
    const graph = await CodeGraph.init(fresh);
    try { expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { graph.close(); }
    const published = openSharedIndex(checkout).connection!;
    const oracle = createDatabase(getDatabasePath(fresh), { readOnly: true }).db;
    try {
      const trace = JSON.stringify({ published: probeFacts(published.getDb(), probe), oracle: probeFacts(oracle, probe), context });
      const nodeRows = (db: SqliteDatabase) => db.prepare('SELECT id, kind, name, qualified_name, file_path FROM nodes ORDER BY id').all();
      expect(nodeRows(published.getDb()), `${label}: nodes against a fresh index ${trace}`).toEqual(nodeRows(oracle));
      for (const table of ['edges', 'unresolved_refs'] as const) {
        expect(orderedPayload(published.getDb(), table), `${label}: ${table} against a fresh index ${trace}`)
          .toEqual(orderedPayload(oracle, table));
      }
    } finally { oracle.close(); published.close(); }
  };
  const before = read('base');
  const keyedStep = await sync(keyed);
  const rebuiltStep = await sync(rebuilt, true);
  const evidence = (extra: object = {}) => JSON.stringify({ keyedStep, rebuiltStep, before, ...extra });
  expect(keyedStep, evidence()).toMatchObject({ outcome: { kind: 'ready' }, runs: [{ route: 'keyed' }] });
  expect(rebuiltStep.outcome, `the exact rebuild did not publish: ${evidence()}`).toMatchObject({ kind: 'ready' });
  if (!sameAsBase) {
    expect(rebuiltStep, `the exact rebuild did not run: ${evidence()}`)
      .toMatchObject({ runs: [{ prior: true, route: 'fallback', reason: 'edit-shape-exit' }] });
  }
  const sealed = read('rebuilt');
  console.log(`B3REVFIX1_SEALED ${JSON.stringify({ sealed: { ...sealed, probe: undefined }, rebuiltStep })}`);
  expect(sealed.frameworks !== sealed.baseFrameworks, `the rebuild's framework set against the base's: ${evidence({ sealed })}`)
    .toBe(frameworksChange);
  if (!sameAsBase) {
    expect(JSON.stringify(sealed.probe) !== JSON.stringify(before.probe), `the rebuild changes the probe file: ${evidence({ sealed })}`)
      .toBe(true);
  }
  if (!diagnose) {
    expect({ receipts: sealed.receipts, recordedReason: sealed.recordedReason }, `the exact rebuild published no keyed receipts: ${evidence({ sealed })}`)
      .toEqual({ receipts: SEALED_RECEIPTS, recordedReason: null });
  }
  await parity('rebuilt', JSON.stringify({ sealed: { ...sealed, probe: undefined } }));
  const nextStep = await sync(next, false, nextRemoves);
  const unchanged = await sync({});
  const record = evidence({ sealed, nextStep, unchanged });
  console.log(`B3REVFIX1_NEXT ${JSON.stringify({ nextStep, unchanged })}`);
  expect(nextStep, `the next edit after the exact rebuild is not keyed: ${record}`)
    .toMatchObject({ outcome: { kind: 'ready' }, runs: [{ route: 'keyed' }] });
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts }, `the unchanged sync did not keep the overlay: ${record}`)
    .toEqual({ runs: 0, attempts: 0 });
  await parity('next', JSON.stringify({ sealed: { ...sealed, probe: undefined }, nextStep }));
  // Fix D's claim, read directly: the exact seed sealed the edge order receipt.
  expect(sealed.edgeOrder, `D: the exact rebuild sealed no edge order receipt: ${JSON.stringify({ sealed: { ...sealed, probe: undefined } })}`).toBe(true);
}, 300_000);
