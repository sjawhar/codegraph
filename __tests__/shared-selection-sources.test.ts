/**
 * Repair plan section 6: one reader selection over two sources. The keyed sync
 * reads its staged database through schemaSelectionSource; T3's base update reads
 * a sealed parent base and a fresh index of the target through
 * parentBaseSelectionSource. Both feed selectChangedReaders, so for one parent P
 * and one target tree T both must return the same route, the same producers (P's
 * raw reference rowids) and the same touched keys, and the producers must hold
 * the readers whose answer the fixture's change alters.
 *
 * ANSWER_FIELDS is checked against the resolver, not against a list: every
 * `nodes` column outside the identity facts is mutated in turn, and the columns
 * whose mutation changes a resolver answer must be exactly ANSWER_FIELDS.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, vi } from 'vitest';
import CodeGraph, { DatabaseConnection, getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { loadGoModule } from '../src/resolution/go-module';
import * as inputReader from '../src/resolution/input-reader';
import { clearNameMatcherMemos } from '../src/resolution/name-matcher';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { contentClassReader } from '../src/shared/content-class-stage';
import * as selection from '../src/shared/dependency-selection';
import { readCheckoutInput } from '../src/resolution/manifest-scope';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { classifyInheritedInputChanges } from '../src/shared/replay-dependency-selection';
import * as hierarchyVisibility from '../src/shared/replay-hierarchy-visibility';
import { generationDirectory, openSharedIndex, readManifest } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const repo = 'github.com/example/selection-sources';
// A base with no reference refuses before selection (repair plan 2.5 row 1).
const unrelated = { 'unrelated.ts': 'function isolated() {}\nexport function isolatedCaller() { isolated(); }\n' };

/** A reader the fixture text names: the reference `name` of `kind` written in `file`. */
interface NamedReader { file: string; kind: string; name: string }

interface SelectionCase {
  /** Files committed in the parent P. */
  before: Record<string, string>;
  /** The target T: these writes over P; null deletes a file. */
  change: Record<string, string | null>;
  /** Readers whose answer the change alters: each must be among the producers. */
  readers: NamedReader[];
  /** Synthesis passes whose language gate is off for the whole case. */
  disabledPasses?: readonly string[];
  /**
   * P holds post-extract output (here the React route table's route node). The pre-seal form of arm U
   * selects before T's post-extract runs, so it reads that output as removed and may select more than
   * arm S, never less: for it the case checks that arm U holds arm S's producers and touched keys.
   * The sealed form still checks equality.
   */
  preSealSuperset?: boolean;
}

interface Arm {
  result: selection.SelectionResult;
  changedPaths: readonly string[];
  inputPaths: readonly string[];
  /** For each producer, the touched addresses (`kind|key`) whose posting lookup yielded it. */
  selectors: Map<number, string[]>;
  /** Arm S: the framework sets its change carried (ChangeSet.frameworks). */
  frameworks?: selection.FrameworkSets;
}

/** Edges and references of a graph, named so a failure shows which symbols differ. */
interface GraphRows { edges: string[]; refs: string[] }

interface CaseOptions {
  /** A posting kind that arm S's lookup leaves out: the selector control. */
  dropSchemaKind?: string;
  /** Posting kinds that arm S's lookup leaves out, with `dropSchemaKind`. */
  dropSchemaKinds?: readonly string[];
  /** A posting kind that arm U's lookup leaves out. */
  dropParentBaseKind?: string;
  /**
   * For the named readers only, the one posting kind (or one `kind|key` address) both arms'
   * lookups may select them through; null selects them through none. The lookup still yields
   * every other reader.
   */
  namedThrough?: string | null;
  /**
   * Arm S's sync re-runs only the readers the shared selection returns: the readers that
   * planHierarchyVisibility finds while the batches run are withheld. T3's base update has
   * only selectChangedReaders, so this is the sync it can make.
   */
  withholdVisibilityReaders?: boolean;
  /**
   * Arm S's sync does not run (its keyed patch leaves before selection at an exit another PR
   * closes): arm U alone selects over P and a fresh index of T, as T3's base update does.
   * `routes` and `schema` stay empty and `published` is undefined.
   */
  parentBaseOnly?: boolean;
  /**
   * After arm S's first sync publishes its overlay, write these files and sync again: the second
   * sync selects over a prior overlay. Arm U's target T holds both changes.
   */
  secondChange?: Record<string, string | null>;
  /** With `secondChange`: read the overlay the first sync published before the second sync runs. */
  readFirstOverlay?: boolean;
  /**
   * Name each edge's target by its qualified name and line, not by its name alone: two declarations
   * of one name in one file are then two targets.
   */
  exactTargets?: boolean;
}

interface CaseRun {
  routes: Array<{ route?: string; reason?: string }>;
  schema: Arm[];
  /** Arm U over the sealed fresh index of T. */
  parentBase: Arm;
  /** Arm U at T3's call point: after captureBaseFacts, before resolveFullIndex seals the raw facts. */
  preSeal: Arm;
  /** P's raw references by rowid: `file:line:kind:name`. */
  references: Map<number, string>;
  /** P's references a framework appended after extraction (resolution_post_extract_refs), by id: `file:line:kind:name`. */
  appended: Map<number, string>;
  /**
   * For each appended reference of P, the IDs of the nodes its file's edges of its kind reach under
   * its name, in P (`parent`) and in the fresh index of T (`target`): the reference's answer on each side.
   */
  appendedTargets: Map<number, { parent: string[]; target: string[] }>;
  /** The named readers, resolved to P's rowids. */
  named: Map<string, number[]>;
  /** P's postings (`kind|key`) of each named reader. */
  postings: Map<number, string[]>;
  /** Resolver inputs whose recorded answer no longer replays during the sync (`op path`). */
  failedInputs: string[];
  /** The graph the sync published (none with `parentBaseOnly`), a fresh index of T, and P's graph. */
  published?: GraphRows;
  fresh: GraphRows;
  parent: GraphRows;
  /** With `withholdVisibilityReaders`: the readers planHierarchyVisibility found and the sync did not re-run. */
  withheld: number[];
  /** The resolving frameworks P recorded (resolver_frameworks_at_index), or null. */
  parentFrameworks: readonly string[] | null;
  /**
   * With `readFirstOverlay`: the overlay the first sync published, read before the second sync: the
   * resolving frameworks it recorded (null: none), its graph, and the arm S selections the first sync made.
   */
  firstSync?: { frameworks: readonly string[] | null; rows: GraphRows; selections: number };
}

const cases: Record<string, SelectionCase> = {
  // Review M5: P's React route table reference `Home` (the framework suffix,
  // resolution_post_extract_refs) has no raw row. A new Python `Home` touches the name it reads, so
  // both sources must hold it live and select it.
  'React route table reference': {
    before: {
      'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
      'src/Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
      'src/routes.tsx': "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n",
      'src/App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
        'export default function App() {\n  return useRoutes(routes);\n}\n',
    },
    change: { 'home.py': 'class Home:\n    pass\n' },
    readers: [],
    preSealSuperset: true,
  },

  // Same line count and columns: no declaration fact changes (ruling 136 item 2), so
  // no reader in another file is named; the sources must still agree.
  'body edit': {
    before: {
      'provider.ts': 'export function target() {\n  return 1;\n}\n',
      'reader.ts': "import { target } from './provider';\nexport function read() { return target(); }\n",
    },
    change: { 'provider.ts': 'export function target() {\n  return 2;\n}\n' },
    readers: [],
  },
  'declaration rename': {
    before: {
      'provider.ts': 'function leaf() {}\nexport function oldName() { leaf(); }\n',
      'reader.ts': "import { oldName } from './provider';\nexport function read() { oldName(); }\n",
    },
    change: { 'provider.ts': 'function leaf() {}\nexport function newName() { leaf(); }\n' },
    readers: [{ file: 'reader.ts', kind: 'calls', name: 'oldName' }],
  },
  // A script's global declaration: the reader probes no file, so no base resolver input changes.
  'file addition': {
    before: { 'main.ts': 'export function main() { return helper(); }\n' },
    change: { 'helper.ts': 'function helper() { return 1; }\n' },
    readers: [{ file: 'main.ts', kind: 'calls', name: 'helper' }],
  },
  // The parent's import probed the missing file, a base resolver input the addition changes.
  'file addition through an import': {
    before: { 'main.ts': "import { helper } from './helper';\nexport function main() { helper(); }\n" },
    change: { 'helper.ts': 'export function helper() {}\n' },
    readers: [{ file: 'main.ts', kind: 'calls', name: 'helper' }],
  },
  'file deletion': {
    before: {
      'main.ts': "import { helper } from './helper';\nexport function main() { helper(); }\n",
      'helper.ts': 'export function helper() {}\n',
    },
    change: { 'helper.ts': null },
    readers: [{ file: 'main.ts', kind: 'calls', name: 'helper' }],
  },
  // Repair plan section 6: a header added in an earlier include search directory than the one the
  // parent's include resolved to.
  'cpp include header in an earlier search directory': {
    before: { 'include/util.h': 'int util_one();\n', 'src/a.cpp': '#include "util.h"\nint use() { return util_one(); }\n' },
    change: { 'src/util.h': 'int util_two();\n' },
    readers: [{ file: 'src/a.cpp', kind: 'imports', name: 'util.h' }],
  },
  // Ruling 190: lib/b.dart fills the package memo and lib/c.dart reads through it.
  // The flutterEdges guard is off so the keyed selection itself is compared.
  'dart two readers': {
    before: {
      'pubspec.yaml': 'name: app1\n', 'lib/a.dart': 'void foo() {}\n',
      'lib/b.dart': "import 'package:app1/a.dart';\nvoid bar() { foo(); }\n",
      'lib/c.dart': "import 'package:app1/a.dart';\nvoid baz() { foo(); }\n",
    },
    change: { 'pubspec.yaml': 'name: app2\n' },
    readers: [
      { file: 'lib/b.dart', kind: 'imports', name: 'package:app1/a.dart' },
      { file: 'lib/c.dart', kind: 'imports', name: 'package:app1/a.dart' },
    ],
    disabledPasses: ['flutterEdges'],
  },
};

/**
 * Expected failures, in the form of repair plan 1 "Test files land first" (PR t's
 * helper `./expected-red`): each listed test must fail with its reason until the
 * named PR lands; an early green or another error fails the test.
 */
const EXPECTED_RED: ExpectedRedTable = {
};

const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

function disablePasses(names: readonly string[]): () => void {
  const restore: Array<() => void> = [];
  for (const name of names) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  return () => { for (const undo of restore) undo(); };
}

// Contains edges carry no resolution.
const EDGES = (at: string, exactTargets = false) => `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || ${exactTargets ? "coalesce(t.qualified_name, t.name, '') || '@' || t.start_line" : "coalesce(t.name, '')"} AS target,
  e.line, e.col, e.provenance, e.metadata
  FROM ${at}edges e JOIN ${at}nodes s ON s.id = e.source JOIN ${at}nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = (at: string) => `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM ${at}unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

/** The graph of `db`, or of its attached `base` (P). */
function readRows(db: SqliteDatabase, schema?: 'base', exactTargets = false): GraphRows {
  const at = schema ? `${schema}.` : '';
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES(at, exactTargets)), refs: rows(REFS(at)) };
}

/**
 * A posting lookup that records which address yielded each producer, less the postings of `drop`.
 * Every other member of the lookup is the source's own.
 */
function observedPostings(
  postings: selection.PostingLookup, selectors: Map<number, string[]>, drop?: string | readonly string[],
  admit?: (producer: number, kind: string, key: string) => boolean,
): selection.PostingLookup {
  const dropped = new Set(typeof drop === 'string' ? [drop] : drop ?? []);
  const readers = function* (address: selection.LookupAddress): Generator<selection.ProducerId> {
    if (dropped.has(address[0])) return;
    for (const producer of postings.readers(address)) {
      if (admit && !admit(producer, address[0], address[1])) continue;
      const addresses = selectors.get(producer) ?? [];
      addresses.push(`${address[0]}|${address[1]}`);
      selectors.set(producer, addresses);
      yield producer;
    }
  };
  return new Proxy(postings, {
    get: (target, property) => property === 'readers' ? readers : Reflect.get(target, property, target) as unknown,
  });
}

/** P's rowids of the named readers, read from the predecessor side of a source. */
function namedProducers(view: selection.SelectionView, readers: readonly NamedReader[]): Set<number> {
  const ids = new Set<number>();
  for (const reader of readers) {
    for (const ref of view.bundle(reader.file).refs) {
      if (ref.reference_kind === reader.kind && ref.reference_name === reader.name) ids.add(Number(ref.id));
    }
  }
  return ids;
}

/** The `namedThrough` filter of one arm, or undefined when the option is not set. */
function admitNamed(
  view: selection.SelectionView, readers: readonly NamedReader[], through: string | null | undefined,
): ((producer: number, kind: string, key: string) => boolean) | undefined {
  if (through === undefined) return undefined;
  const named = namedProducers(view, readers);
  if (named.size === 0) throw new Error(`no named reader is a reference of P: ${JSON.stringify(readers)}`);
  return (producer, kind, key) => !named.has(producer) || kind === through || `${kind}|${key}` === through;
}

/** P's raw references by rowid (`file:line:kind:name`), the named readers' rowids and their postings, read from `base`. */
function readParent(
  db: SqliteDatabase, readers: readonly NamedReader[],
): Pick<CaseRun, 'references' | 'appended' | 'named' | 'postings'> {
  const references = new Map<number, string>();
  const rows = db.prepare(`SELECT rowid AS producer, file_path, line, reference_kind, reference_name
    FROM base.raw_unresolved_refs ORDER BY rowid`).all() as Array<Record<string, string | number>>;
  for (const row of rows) {
    references.set(Number(row.producer), `${row.file_path}:${row.line}:${row.reference_kind}:${row.reference_name}`);
  }
  const appended = new Map<number, string>();
  for (const row of db.prepare(`SELECT id, file_path, line, reference_kind, reference_name
    FROM base.resolution_post_extract_refs ORDER BY id`).all() as Array<Record<string, string | number>>) {
    appended.set(Number(row.id), `${row.file_path}:${row.line}:${row.reference_kind}:${row.reference_name}`);
  }
  const named = new Map<string, number[]>();
  for (const reader of readers) {
    named.set(`${reader.file}:${reader.kind}:${reader.name}`, rows.filter(row => row.file_path === reader.file &&
      row.reference_kind === reader.kind && row.reference_name === reader.name).map(row => Number(row.producer)));
  }
  const posted = db.prepare(`SELECT kind || '|' || key AS address FROM base.resolution_dependency_posting
    WHERE producer = ? ORDER BY kind, key`);
  const postings = new Map<number, string[]>();
  for (const ids of named.values()) {
    for (const id of ids) postings.set(id, posted.all(id).map(row => String(row.address)));
  }
  return { references, appended, named, postings };
}

/** For each appended reference of P, the node IDs its file's edges of its kind reach under its name, in P and in `main`. */
function readAppendedTargets(db: SqliteDatabase): CaseRun['appendedTargets'] {
  const targets = (schema: 'base' | 'main') => db.prepare(`SELECT DISTINCT t.id FROM ${schema}.edges e
    JOIN ${schema}.nodes s ON s.id = e.source JOIN ${schema}.nodes t ON t.id = e.target
    WHERE s.file_path = ? AND e.kind = ? AND t.name = ? ORDER BY t.id`);
  const parent = targets('base');
  const target = targets('main');
  const result: CaseRun['appendedTargets'] = new Map();
  for (const row of db.prepare(`SELECT id, file_path, reference_kind, reference_name
    FROM base.resolution_post_extract_refs ORDER BY id`).all() as Array<Record<string, string | number>>) {
    const args = [row.file_path, row.reference_kind, row.reference_name] as const;
    result.set(Number(row.id), {
      parent: parent.all(...args).map(edge => String(edge.id)), target: target.all(...args).map(edge => String(edge.id)),
    });
  }
  return result;
}

/** The published overlay: the resolving frameworks it recorded, its graph, and the arm S selections made so far. */
function readOverlay(checkout: NonNullable<ReturnType<typeof sharedCheckout>>, selections: number): NonNullable<CaseRun['firstSync']> {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The first sync's overlay did not open (${status.state}: ${status.refusal ?? ''})`);
  try {
    const db = connection.getDb();
    const recorded = db.prepare(`SELECT value FROM main.project_metadata WHERE key = 'resolver_frameworks_at_index'`).get();
    const frameworks = typeof recorded?.value === 'string' ? JSON.parse(recorded.value) as string[] : null;
    return { frameworks, rows: readRows(db), selections };
  } finally { connection.close(); }
}

/** Build P, sync T over it (arm S), then select over P and a fresh index of T (arm U). */
async function runCase(spec: SelectionCase, options: CaseOptions = {}): Promise<CaseRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-selection-sources-'));
  const restorePasses = disablePasses(spec.disabledPasses ?? []);
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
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
    writeFiles(root, { ...unrelated, ...spec.before });
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);

    // Arm S: the keyed sync's own call, through schemaSelectionSource over its stage.
    writeFiles(root, spec.change);
    const routes: CaseRun['routes'] = [];
    const schema: Arm[] = [];
    let baseDbPath: string | undefined;
    const replayOverlay = replay.replayOverlay;
    const overlay = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      baseDbPath = options.baseDbPath;
      const result = await replayOverlay({ ...options, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    const failedInputs: string[] = [];
    const replayInput = inputReader.replayInput;
    const replayed = vi.spyOn(inputReader, 'replayInput').mockImplementation((at, witness) => {
      const held = replayInput(at, witness);
      if (!held) failedInputs.push(`${witness.op.op} ${witness.op.path}`);
      return held;
    });
    const selectChangedReaders = selection.selectChangedReaders;
    const selected = vi.spyOn(selection, 'selectChangedReaders').mockImplementation((views, postings, change) => {
      const selectors = new Map<number, string[]>();
      const admit = admitNamed(views.before, spec.readers, options.namedThrough);
      const drop = [...(options.dropSchemaKind ? [options.dropSchemaKind] : []), ...(options.dropSchemaKinds ?? [])];
      const result = selectChangedReaders(views, observedPostings(postings, selectors, drop, admit), change);
      schema.push({ result, changedPaths: [...change.changedPaths], inputPaths: [...change.inputPaths], selectors, frameworks: change.frameworks });
      return result;
    });
    const withheld: number[] = [];
    let firstSync: CaseRun['firstSync'];
    const planVisibility = hierarchyVisibility.planHierarchyVisibility;
    const visibility = options.withholdVisibilityReaders
      ? vi.spyOn(hierarchyVisibility, 'planHierarchyVisibility').mockImplementation((db, inputs) => {
        const plan = planVisibility(db, inputs);
        return {
          get work() { return plan.work; },
          get retiredContributionKeys() { return plan.retiredContributionKeys; },
          select() {
            withheld.push(...plan.select());
            return [];
          },
          afterBatch(phase, batch, changes) {
            withheld.push(...plan.afterBatch(phase, batch, changes));
            return [];
          },
        };
      })
      : undefined;
    try {
      if (options.parentBaseOnly) baseDbPath = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
      else {
        expect(await syncShared(checkout)).toBe(generation);
        if (options.secondChange) {
          if (options.readFirstOverlay) firstSync = readOverlay(checkout, schema.length);
          writeFiles(root, options.secondChange);
          expect(await syncShared(checkout)).toBe(generation);
        }
      }
    } catch (error) {
      // A sync error ends the case before arm U runs (b1's strict mode throws at an edit-shape
      // exit). Name the resolver inputs that no longer replayed and P's postings of the named
      // readers, so an expected red can require its cause and the kind its row reads.
      if (error instanceof Error) {
        const parent = createDatabase(':memory:').db;
        try {
          attachImmutableBase(parent, path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db'));
          const { references, postings } = readParent(parent, spec.readers);
          const posted = Object.fromEntries([...postings].map(([id, list]) => [`${id} ${references.get(id)}`, list]));
          error.message += `; failed resolver inputs ${JSON.stringify(failedInputs)}; postings of the named readers in P ${JSON.stringify(posted)}`;
        } catch (unread) {
          error.message += `; P's postings unread: ${unread instanceof Error ? unread.message : String(unread)}`;
        } finally { parent.close(); }
      }
      throw error;
    } finally {
      visibility?.mockRestore();
      selected.mockRestore();
      replayed.mockRestore();
      overlay.mockRestore();
    }
    if (!baseDbPath) throw new Error('The sync made no overlay replay');
    let published: GraphRows | undefined;
    if (!options.parentBaseOnly) {
      const { connection, status } = openSharedIndex(checkout);
      if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
      try { published = readRows(connection.getDb(), undefined, options.exactTargets); } finally { connection.close(); }
    }

    // Arm U: a fresh index of T with P attached as `base`, as T3's base update holds them.
    const basePath = baseDbPath;
    const targetRoot = path.join(directory, 'target');
    git(directory, ['clone', '-q', '--no-hardlinks', root, targetRoot]);
    git(targetRoot, ['checkout', '-q', parentCommit]);
    writeFiles(targetRoot, spec.change);
    if (options.secondChange) writeFiles(targetRoot, options.secondChange);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'unused-store'));
    const written = [...new Set([...Object.keys(spec.change), ...Object.keys(options.secondChange ?? {})])];
    // T3's input: inputPaths are every changed path; changedPaths are those indexed in P or T;
    // targetFrameworks are the frameworks a resolver detected over T; changedInputOperations are
    // P's changed resolver operations that P's readers own, every posting a positive producer
    // (T3 39837f8cf, src/shared/base-resolution-scope.ts); readInput reads T's changed manifests.
    const inheritedInputs = readManifest(checkout.repoDir, generation).resolutionInputs;
    // Arm S reads T's Python root-set key from its own resolver; arm U, from a resolver over T (T3 holds one).
    let targetRoots: string | undefined;
    const parentBaseArm = (db: SqliteDatabase, targetFrameworks: readonly string[]): Arm => {
      const indexed = db.prepare(`SELECT 1 FROM base.files WHERE path = @file
        UNION ALL SELECT 1 FROM main.files WHERE path = @file LIMIT 1`);
      const changedPaths = written.filter(file => indexed.get({ file }) !== undefined);
      const posted = db.prepare(`SELECT producer FROM base.resolution_dependency_posting
        WHERE kind = 'input-operation' AND key = ?`);
      const changedInputOperations = classifyInheritedInputChanges(targetRoot, inheritedInputs).changedOperations
        .filter(operation => {
          const producers = posted.all(operation).map(row => Number(row.producer));
          return producers.length > 0 && producers.every(producer => Number.isSafeInteger(producer) && producer > 0);
        });
      const roots = targetRoots;
      // T3 reads the content classes of T's changed files from T's checkout, as the keyed sync does.
      const source = selection.parentBaseSelectionSource(db, {
        changedPaths, inputPaths: written, targetFrameworks, changedInputOperations,
        targetPythonRoots: roots === undefined ? undefined : () => roots,
        contentClassesOf: contentClassReader(targetRoot, () => true),
        readInput: file => readCheckoutInput(targetRoot, file),
        goModulePath: dir => loadGoModule(path.join(targetRoot, dir))?.modulePath ?? null,
      });
      const selectors = new Map<number, string[]>();
      return {
        result: selection.selectChangedReaders(source.views,
          observedPostings(source.postings, selectors, options.dropParentBaseKind,
            admitNamed(source.views.before, spec.readers, options.namedThrough)), source.change),
        changedPaths: [...source.change.changedPaths], inputPaths: [...source.change.inputPaths], selectors,
      };
    };
    const graph = await CodeGraph.init(targetRoot);
    // T3's base update selects after captureBaseFacts and before resolveFullIndex: the raw
    // facts are not sealed yet (temp.before_nodes). Read that form on the indexing connection.
    let preSeal: Arm | undefined;
    const resolveFullIndex = ReferenceResolver.prototype.resolveFullIndex;
    const resolving = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex').mockImplementation(
      function (this: ReferenceResolver, ...args: Parameters<ReferenceResolver['resolveFullIndex']>) {
        const db = (graph as unknown as { db: DatabaseConnection }).db.getDb();
        attachImmutableBase(db, basePath);
        // Detection over T, as resolveFullIndex runs it first.
        this.initialize();
        targetRoots = this.pythonRootSetKey();
        try { preSeal = parentBaseArm(db, this.getDetectedFrameworks()); } finally { db.exec('DETACH DATABASE base'); }
        return resolveFullIndex.apply(this, args);
      });
    try {
      expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
        .toMatchObject({ success: true, filesErrored: 0 });
    } finally {
      resolving.mockRestore();
      graph.close();
    }
    if (!preSeal) throw new Error('indexAll of T made no resolveFullIndex call');
    const db = createDatabase(getDatabasePath(targetRoot)).db;
    try {
      attachImmutableBase(db, basePath);
      // The sealed fresh index records the frameworks its resolver detected over T.
      const recorded = db.prepare(`SELECT value FROM main.project_metadata WHERE key = 'resolver_frameworks_at_index'`).get();
      if (typeof recorded?.value !== 'string') throw new Error('The fresh index of T recorded no resolver frameworks');
      const parentBase = parentBaseArm(db, JSON.parse(recorded.value) as string[]);
      const { references, appended, named, postings } = readParent(db, spec.readers);
      return {
        routes, schema, parentBase, preSeal, references, appended, appendedTargets: readAppendedTargets(db), named, postings,
        failedInputs, published, fresh: readRows(db, undefined, options.exactTargets), parent: readRows(db, 'base', options.exactTargets),
        withheld,
        parentFrameworks: selection.recordedResolverFrameworks(db, 'base'), firstSync,
      };
    } finally { db.close(); }
  } finally {
    scorer.mockRestore();
    restorePasses();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const keyText = (keys: readonly selection.LookupAddress[]) => [...new Set(keys.map(([kind, key]) => `${kind}|${key}`))].sort();

function describeProducers(run: CaseRun, result: selection.SelectionResult): string[] {
  return result.route === 'keyed' ? result.producers.map(id => `${id} ${run.references.get(id) ?? '(not a P reference)'}`) : [];
}

/** Both arms return the same route, producers and touched keys; arm U in both of its forms. */
function expectSameSelection(run: CaseRun, spec?: SelectionCase): void {
  if (run.schema.length === 0) {
    throw new Error(`arm S made no bundle-route selection: sync routes ${JSON.stringify(run.routes)}; ` +
      `failed resolver inputs ${JSON.stringify(run.failedInputs)}`);
  }
  expect(run.schema.length, `arm S selections with bundles (sync routes ${JSON.stringify(run.routes)})`).toBe(1);
  const schema = run.schema[0]!;
  const s = schema.result;
  const refusal = (result: selection.SelectionResult) => result.route === 'refused' ? String(result.refusal) : '';
  for (const [form, parentBase] of [['sealed', run.parentBase], ['pre-seal', run.preSeal]] as const) {
    const against = `of parentBaseSelectionSource against schemaSelectionSource (${form} fresh index)`;
    expect(new Set(parentBase.changedPaths), `changed paths ${against}`).toEqual(new Set(schema.changedPaths));
    expect(new Set(parentBase.inputPaths), `input paths ${against}`).toEqual(new Set(schema.inputPaths));
    const u = parentBase.result;
    expect(u.route, `route ${refusal(u)} ${against} ${refusal(s)}`).toBe(s.route);
    expect(s.route, `route ${refusal(s)}`).toBe('keyed');
    if (s.route !== 'keyed' || u.route !== 'keyed') return;
    if (form === 'pre-seal' && spec?.preSealSuperset) {
      expect(describeProducers(run, u), `producers ${against}`).toEqual(expect.arrayContaining(describeProducers(run, s)));
      expect(keyText(u.touchedKeys), `touched keys ${against}`).toEqual(expect.arrayContaining(keyText(s.touchedKeys)));
      continue;
    }
    expect(describeProducers(run, u), `producers ${against}`).toEqual(describeProducers(run, s));
    expect(keyText(u.touchedKeys), `touched keys ${against}`).toEqual(keyText(s.touchedKeys));
  }
}

/** Every reader the fixture names is one of P's references and is selected. */
function expectNamedReaders(run: CaseRun): void {
  const s = run.schema[0]!.result;
  const producers = new Set(s.route === 'keyed' ? s.producers : []);
  const missing: string[] = [];
  for (const [reader, ids] of run.named) {
    if (ids.length === 0) {
      throw new Error(`the fixture names ${reader}, which is not a reference of P: ${JSON.stringify([...run.references.values()])}`);
    }
    for (const id of ids) if (!producers.has(id)) missing.push(`${id} ${run.references.get(id)}`);
  }
  if (missing.length) {
    throw new Error(`named readers missing from producers: ${JSON.stringify(missing)}; producers ${JSON.stringify(describeProducers(run, s))}`);
  }
}

describe.runIf(process.platform === 'linux')('both selection sources select the same readers', () => {
  for (const name of Object.keys(cases)) {
    test(`same readers: ${name}`, async () => {
      const run = await runCase(cases[name]!);
      expectSameSelection(run, cases[name]);

      expectNamedReaders(run);
    }, 180_000);
  }
});

// ---- Content-class contacts: each source touches only the classes a changed file is in now ----

/**
 * Ruling 199 (c2's D4; the D4 merge ports it to deriveChangedReaders): an indexed changed file
 * touches ('content-class', id) for each class it is in now, read from its bytes. Arm S reads them
 * through the keyed sync's contentClassReader. Arm U must read T's bytes as well: with no reader the
 * derivation touches every class the path can be in (contentClassesNamed), for a `.ts` file
 * react-native-bridge and both angular route classes, on every edit. Each row names the
 * content-class keys its edit reaches; each arm, arm U in both forms, must touch exactly those, so
 * a source that touches a class the file is not in fails, and so does one that touches none.
 */
const contentClassRows: Record<string, SelectionCase & { classes: readonly string[] }> = {
  // provider.ts holds no class's marker before or after the edit.
  'a .ts edit in no class': { ...cases['body edit']!, classes: [] },
  // The edit writes `loadChildren` into provider.ts: it joins angular-route-mounts, and no other class.
  'a .ts edit that joins one class': {
    ...cases['body edit']!,
    change: { 'provider.ts': 'export function target() {\n  return 2; // loadChildren\n}\n' },
    classes: ['content-class|angular-route-mounts'],
  },
};

describe.runIf(process.platform === 'linux')('each source touches only the content classes a changed file is in now', () => {
  for (const [name, row] of Object.entries(contentClassRows)) {
    test(`content classes: ${name}`, async () => {
      const run = await runCase(row);
      expect(run.schema.length, `arm S selections with bundles (sync routes ${JSON.stringify(run.routes)})`).toBe(1);
      const arms = [['S', run.schema[0]!], ['U', run.parentBase], ['U pre-seal', run.preSeal]] as const;
      for (const [arm, { result }] of arms) {
        if (result.route !== 'keyed') throw new Error(`arm ${arm} refused: ${String(result.refusal)}`);
        expect(keyText(result.touchedKeys).filter(key => key.startsWith('content-class|')), `arm ${arm}: touched content-class keys`)
          .toEqual(row.classes);
      }
    }, 180_000);
  }
});

// Ruling 190 item 6 and repair plan section 6: T3's base update selects through the parent base
// source alone, so its liveness check must know a reader a framework appends after extraction
// (base.resolution_post_extract_refs), as well as a raw extraction reference. Arm U alone: the keyed
// sync on a base with appended references exits at its predecessor proof until b3's framework-suffix
// port (D5, `B4:` of shared-r9-review-controls.test.ts), and this test reads no keyed sync.
// Test by T3 (R9 branch infra-6812/r9-b2-post-extract-owner, 8075d3e52).
describe.runIf(process.platform === 'linux')('the parent base source selects appended readers', () => {
  test('parent base readers include a reference a framework appended after extraction', async () => {
    const screen = 'export function Screen() { return null; }\n';
    const run = await runCase({
      before: {
        'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^7.0.0' } }),
        'screen.tsx': screen,
        // routes.tsx names Screen without importing it: the route's appended reference is its only reader.
        'routes.tsx': "export const routes = [{ path: '/new', Component: Screen }];\n",
        'router.tsx': "import { createBrowserRouter } from 'react-router-dom';\nimport { routes } from './routes';\n" +
          'export const router = createBrowserRouter(routes);\n',
      },
      // Screen moves down a line: its node ID changes, so the route's reference must re-resolve.
      change: { 'screen.tsx': `\n${screen}` },
      readers: [],
    }, { parentBaseOnly: true });
    const appended = [...run.appended].filter(([, reference]) => /^routes\.tsx:\d+:\w+:Screen$/.test(reference));
    expect(appended, JSON.stringify([...run.appended])).toHaveLength(1);
    const [id, reference] = appended[0]!;
    // The reader's answer changes: P and a fresh index of T resolve it to different nodes.
    const answer = run.appendedTargets.get(id);
    expect(answer?.parent, `${id} ${reference} in P`).toHaveLength(1);
    expect(answer?.target, `${id} ${reference} in T`).toHaveLength(1);
    expect(answer!.target, `${id} ${reference}: answer in T against P`).not.toEqual(answer!.parent);
    for (const [form, arm] of [['sealed', run.parentBase], ['pre-seal', run.preSeal]] as const) {
      const result = arm.result;
      expect(result.route, `${form} route`).toBe('keyed');
      if (result.route !== 'keyed') continue;
      expect(result.producers, `${form}: appended ${id} ${reference} not among producers ${JSON.stringify(describeProducers(run, result))}`)
        .toContain(id);
      // Selected through the keys its own reads posted, not only through the catch-all scope contact.
      expect((arm.selectors.get(id) ?? []).filter(address => address !== 'scope|project'), `${form} addresses of ${id}`).not.toEqual([]);
    }
  }, 180_000);
});

// ---- Section 6 kind table: a row per posting kind whose reader's answer can change ----

interface KindRow extends SelectionCase {
  /** The posting kind that alone selects the named readers. */
  kind: string;
}

/**
 * Each fixture changes what one kind of read answers and nothing else the named reader
 * read, so that kind's posting alone selects it. The row's control leaves that kind
 * out of arm S's posting lookup: the reader is not re-resolved, and a fresh index of
 * T must reject the published graph. A kind with no row here, in `throughRows`,
 * `hierarchyThroughRows` or `walkedRows` is listed UNKNOWN in the b2 report, with what blocks it.
 */
const kindRows: Record<string, KindRow> = {
  // A script declaration in a new file: the reader's global name lookup changes from a miss to a hit.
  name: { kind: 'name', ...cases['file addition']! },
  // PHP function names ignore case: a declaration in the reader's directory, written in other case.
  'lower-name': {
    kind: 'lower-name',
    before: { 'lib/a.php': '<?php\nfunction Helper() { return 1; }\n', 'app/b.php': '<?php\nfunction caller() { return helper(); }\n' },
    change: { 'app/c.php': '<?php\nfunction HELPER() { return 2; }\n' },
    readers: [{ file: 'app/b.php', kind: 'calls', name: 'helper' }],
  },
  // VB.NET names ignore case: a call to a name no declaration folds to, until one is added.
  'folded-name': {
    kind: 'folded-name',
    before: {
      'A.vb': 'Module A\n  Function Other() As Integer\n    Return 1\n  End Function\nEnd Module\n',
      'B.vb': 'Module B\n  Function Caller() As Integer\n    Return Zed()\n  End Function\nEnd Module\n',
    },
    change: { 'C.vb': 'Module C\n  Function ZED() As Integer\n    Return 2\n  End Function\nEnd Module\n' },
    readers: [{ file: 'B.vb', kind: 'calls', name: 'Zed' }],
  },
  // The default export clause changes; no declaration of the module changes.
  source: {
    kind: 'source',
    before: {
      'mod.ts': 'export function one() { return 1; }\nexport function two() { return 2; }\nexport default one;\n',
      'use.ts': "import pick from './mod';\nexport function usePick() { return pick(); }\n",
    },
    change: { 'mod.ts': 'export function one() { return 1; }\nexport function two() { return 2; }\nexport default two;\n' },
    readers: [{ file: 'use.ts', kind: 'calls', name: 'pick' }],
  },
  // A namespaced static call to a class that a new file declares in that namespace.
  qualified: {
    kind: 'qualified',
    before: {
      'lib/a.php': '<?php\nnamespace App;\nclass Util { public static function helper() { return 1; } }\n',
      'app/b.php': '<?php\nnamespace Other;\nfunction caller() { return \\App2\\Util::helper(); }\n',
    },
    change: { 'lib/c.php': '<?php\nnamespace App2;\nclass Util { public static function helper() { return 2; } }\n' },
    readers: [{ file: 'app/b.php', kind: 'calls', name: '\\App2\\Util.helper' }],
  },
  // A new declaration file declares the module a bare import names.
  ambient: {
    kind: 'ambient',
    before: { 'use.ts': "import { f } from 'extmod';\nexport function u() { return f(); }\n" },
    change: { 'types/extmod.d.ts': "declare module 'extmod' {\n  export function f(): void;\n}\n" },
    readers: [{ file: 'use.ts', kind: 'imports', name: 'extmod' }],
  },
  // A tsconfig.json path alias moves to another directory: the reader's derived alias-map input
  // operation for the root folder (ReferenceResolver.readAliases) answers another map.
  'alias-map': {
    kind: 'input-operation',
    before: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["one/*"]}}}\n',
      'one/x.ts': 'export function lx() { return 1; }\n', 'two/x.ts': 'export function lx() { return 2; }\n',
      'use.ts': "import { lx } from '@lib/x';\nexport function useLx() { return lx(); }\n",
    },
    change: { 'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["two/*"]}}}\n' },
    readers: [{ file: 'use.ts', kind: 'imports', name: 'lx' }, { file: 'use.ts', kind: 'calls', name: 'lx' }],
  },
  // go.mod renames the module, so the import path no longer names the package.
  'go-module-layout': {
    kind: 'go-module-layout',
    before: {
      'go.mod': 'module example.com/m\n\ngo 1.21\n', 'pkg/p.go': 'package pkg\n\nfunc Helper() int { return 1 }\n',
      'main.go': 'package main\n\nimport "example.com/m/pkg"\n\nfunc main() { pkg.Helper() }\n',
    },
    change: { 'go.mod': 'module example.com/n\n\ngo 1.21\n' },
    readers: [{ file: 'main.go', kind: 'calls', name: 'pkg.Helper' }],
  },
  // A Pascal unit gains the procedure a bare call names. The call reads the language's
  // procedure names by node kind and nothing else it read changes (probe b2-iface3-probe3b-1).
  'language-kind': {
    kind: 'language-kind',
    before: {
      'util.pas': 'unit Util;\n\ninterface\n\nprocedure Other;\n\nimplementation\n\nprocedure Other;\nbegin\nend;\n\nend.\n',
      'main.pas': 'program Main;\n\nuses Util;\n\nbegin\n  Foo;\nend.\n',
    },
    change: {
      'util.pas': 'unit Util;\n\ninterface\n\nprocedure Other;\nprocedure Foo;\n\nimplementation\n\nprocedure Other;\nbegin\nend;\n\n' +
        'procedure Foo;\nbegin\nend;\n\nend.\n',
    },
    readers: [{ file: 'main.pas', kind: 'references', name: '{call}.Foo' }],
  },
};

/** A selector control: no named reader is selected, the sync stays keyed, and a fresh index of T rejects it. */
function expectUnselectedRejected(run: CaseRun): void {
  const s = run.schema[0]?.result;
  const producers = new Set(s?.route === 'keyed' ? s.producers : []);
  for (const ids of run.named.values()) {
    for (const id of ids) expect(producers.has(id), `${id} ${run.references.get(id)} is selected`).toBe(false);
  }
  const routes = JSON.stringify(run.routes);
  if (routes !== JSON.stringify([{ route: 'keyed' }])) throw new Error(`the sync did not publish through the keyed patch: ${routes}`);
  expect(run.published, 'a fresh index of T rejects the published graph').not.toEqual(run.fresh);
}

/** Each named reader is selected in both arms, and only through addresses of `kind`. */
function expectSelectedOnlyThrough(run: CaseRun, kind: string): void {
  for (const ids of run.named.values()) {
    for (const id of ids) {
      for (const [arm, selectors] of [['S', run.schema[0]!.selectors], ['U', run.parentBase.selectors], ['U pre-seal', run.preSeal.selectors]] as const) {
        const through = [...new Set((selectors.get(id) ?? []).map(address => address.slice(0, address.indexOf('|'))))];
        expect(through, `arm ${arm}: the kinds that select ${id} ${run.references.get(id)} (${JSON.stringify(selectors.get(id))})`)
          .toEqual([kind]);
      }
    }
  }
}

/** Each named reader posted an address of `kind` in P (whose key matches `key`); a failure names what it posted. */
function expectNamedPostings(run: CaseRun, kind: string, key?: RegExp): void {
  for (const [reader, ids] of run.named) {
    if (ids.length === 0) {
      throw new Error(`the fixture names ${reader}, which is not a reference of P: ${JSON.stringify([...run.references.values()])}`);
    }
    for (const id of ids) {
      const posted = run.postings.get(id) ?? [];
      if (!posted.some(address => address.startsWith(`${kind}|`) && (!key || key.test(address.slice(kind.length + 1))))) {
        throw new Error(`${id} ${run.references.get(id)} posts no ${kind} address${key ? ` matching ${key}` : ''} in P: ${JSON.stringify(posted)}`);
      }
    }
  }
}

describe.runIf(process.platform === 'linux')('each posting kind selects its reader through both sources', () => {
  for (const [name, row] of Object.entries(kindRows)) {
    test(`kind ${name}`, async () => {
      const run = await runCase(row);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedOnlyThrough(run, row.kind);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    test(`kind ${name} control: without its postings a fresh index rejects the sync`, async () => {
      const run = await runCase(row, { dropSchemaKind: row.kind });
      expectUnselectedRejected(run);
    }, 180_000);
  }

  // Control (i): an arm U posting lookup that loses one kind is seen. lib/b.dart's import is
  // selected only through source|pubspec.yaml.
  test('control (i): a parent-base lookup without source postings selects other producers', async () => {
    const run = await runCase(cases['dart two readers']!, { dropParentBaseKind: 'source' });
    expect(() => expectSameSelection(run)).toThrow(/producers of parentBaseSelectionSource against schemaSelectionSource/);
  }, 180_000);
});

// ---- The alias-config contact: only a JSON file a resolver read can change an alias map ----

/**
 * T3's Medium 11 (review of t3s 9a6282cd; precision request at dependency-selection.ts:217): an
 * edit to a JSON file that no resolver reads re-resolved every alias importer, because every changed
 * `.json` path touched `alias-config`. The alias loader reads its configuration files through the
 * resolver's input reader, the `extends` chain included, so a configuration file is a JSON file P
 * read. The rows here are controls: an alias configuration edit must still select its importers
 * through their alias map alone, as the kind table's `alias-map` row does for tsconfig.json. L9
 * (INFRA-6812 item 6): an alias importer posts the derived `alias-map` input operation of its config
 * folder, not `alias-config ''`, so the edit selects it only when the map it read changes.
 */
const aliasRow = kindRows['alias-map']!;
const aliasConfigRows: Record<string, KindRow> = {
  // tsconfig.json extends a JSON file with another name; the edit moves that file's path alias.
  'extends target': {
    kind: 'input-operation',
    before: {
      ...aliasRow.before,
      'tsconfig.json': '{"extends":"./config/paths.json"}\n',
      'config/paths.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["one/*"]}}}\n',
    },
    change: { 'config/paths.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["two/*"]}}}\n' },
    readers: aliasRow.readers,
  },
};

describe.runIf(process.platform === 'linux')('the alias-config contact needs a JSON file a resolver read', () => {
  test('an inert JSON edit selects no alias importer', async () => {
    const run = await runCase({
      before: { ...aliasRow.before, 'data.json': '{"x":1}\n' },
      change: { 'data.json': '{"x":2}\n' },
      readers: aliasRow.readers,
    });
    // The named readers are alias importers: P posted their alias map reads.
    expectNamedPostings(run, 'input-operation', /"alias-map"/);
    // The edit changes no answer: a fresh index of T has P's graph.
    expect(run.fresh, 'a fresh index of T against P').toEqual(run.parent);
    expectSameSelection(run);
    for (const [arm, chosen] of [['S', run.schema[0]!], ['U', run.parentBase], ['U pre-seal', run.preSeal]] as const) {
      const result = chosen.result;
      const producers = new Set(result.route === 'keyed' ? result.producers : []);
      for (const ids of run.named.values()) {
        for (const id of ids) {
          expect(producers.has(id), `arm ${arm}: alias importer ${id} ${run.references.get(id)} selected through ` +
            `${JSON.stringify(chosen.selectors.get(id))}`).toBe(false);
        }
      }
    }
    expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
  }, 180_000);

  for (const [name, row] of Object.entries(aliasConfigRows)) {
    test(`an alias configuration edit selects its importers: ${name}`, async () => {
      const run = await runCase(row);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedOnlyThrough(run, row.kind);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);
  }
});

// ---- C2Lead's F1: an edit beside a package import selects no unchanged importer ----

/**
 * C2Lead's F1 (growth case `memo angularRouteTable`): the selected producers grew with the number of
 * files that import a package the edited file also imports. Each importer's import posts the
 * package's `lower-name` read in P, and the edited file's import node has that name, so
 * retainChangedCandidateAnswers touches the key and keeps it unless both sides answer the same. Here
 * the edit is a trailing comment: no node fact changes and a fresh index of T has P's graph, so no
 * importer's answer changes. The importers' paths sort before the edited file's, so the edited file's
 * import node is not the first row of the read in P.
 */
function packageImporters(size: number): SelectionCase {
  const imports = "import { shared } from 'pkg';\n";
  const before: Record<string, string> = {
    'package.json': '{"dependencies":{"pkg":"*"}}\n',
    'src/m.ts': `${imports}export function main() { return shared(); }\n`,
  };
  for (let i = 0; i < size; i++) before[`src/a${i}.ts`] = `${imports}export function use${i}() { return shared(); }\n`;
  return {
    before,
    change: { 'src/m.ts': `${before['src/m.ts']}/* edit 1 */\n` },
    // The unchanged importers, named to read their postings in P; they must not be selected.
    readers: Array.from({ length: size }, (_, i) => ({ file: `src/a${i}.ts`, kind: 'imports', name: 'pkg' })),
  };
}
const IMPORTER_SIZES = [2, 6] as const;

interface ImporterSelection { size: number; producers: string[]; importers: string[]; postingRows: number; keys: string[] }

/** One selection at one population size: its producers, and the importers' references among them with the addresses that selected each. */
function importerSelection(run: CaseRun, arm: Arm, size: number): ImporterSelection {
  const result = arm.result;
  if (result.route !== 'keyed') throw new Error(`size ${size}: route ${result.route}: ${String(result.refusal)}`);
  const importers = result.producers.filter(id => /^src\/a\d+\.ts:/.test(run.references.get(id) ?? ''))
    .map(id => `${id} ${run.references.get(id)} through ${JSON.stringify(arm.selectors.get(id))}`);
  return { size, producers: describeProducers(run, result), importers, postingRows: result.work.postingRows, keys: keyText(result.touchedKeys) };
}

/** No unchanged importer is selected, and the selected producers and posting reads are the same at every size. */
function expectNoImporterGrowth(arm: string, selections: readonly ImporterSelection[]): void {
  const text = JSON.stringify(selections);
  expect(selections.flatMap(entry => entry.importers), `arm ${arm}: unchanged importers selected: ${text}`).toEqual([]);
  expect(new Set(selections.map(entry => entry.producers.length)).size, `arm ${arm}: selected producers by size: ${text}`).toBe(1);
  expect(new Set(selections.map(entry => entry.postingRows)).size, `arm ${arm}: posting rows by size: ${text}`).toBe(1);
}

describe.runIf(process.platform === 'linux')('an edit beside a package import selects no unchanged importer', () => {
  test('importer growth: first sync', async () => {
    const runs: CaseRun[] = [];
    const seen: Record<string, ImporterSelection[]> = { S: [], U: [], 'U pre-seal': [] };
    for (const size of IMPORTER_SIZES) {
      const run = await runCase(packageImporters(size));
      runs.push(run);
      expectNamedPostings(run, 'lower-name');
      expect(run.fresh, `size ${size}: a fresh index of T against P`).toEqual(run.parent);
      if (run.schema.length !== 1) throw new Error(`size ${size}: arm S selections ${run.schema.length}, sync routes ${JSON.stringify(run.routes)}`);
      for (const [arm, chosen] of [['S', run.schema[0]!], ['U', run.parentBase], ['U pre-seal', run.preSeal]] as const) {
        seen[arm]!.push(importerSelection(run, chosen, size));
      }
    }
    for (const [arm, selections] of Object.entries(seen)) expectNoImporterGrowth(arm, selections);
    for (const run of runs) {
      expectSameSelection(run);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }
  }, 400_000);

  test('importer growth: second sync over a prior overlay', async () => {
    const seen: ImporterSelection[] = [];
    for (const size of IMPORTER_SIZES) {
      const spec = packageImporters(size);
      const run = await runCase(spec, { secondChange: { 'src/m.ts': `${spec.change['src/m.ts']}/* edit 2 */\n` } });
      expectNamedPostings(run, 'lower-name');
      expect(run.fresh, `size ${size}: a fresh index of T against P`).toEqual(run.parent);
      const routes = JSON.stringify(run.routes);
      if (routes !== JSON.stringify([{ route: 'keyed' }, { route: 'keyed' }]) || run.schema.length !== 2) {
        throw new Error(`size ${size}: both syncs must select through the keyed patch: routes ${routes}, arm S selections ${run.schema.length}`);
      }
      seen.push(importerSelection(run, run.schema[1]!, size));
      expect(run.published, `size ${size}: the published graph against a fresh index of T`).toEqual(run.fresh);
    }
    expectNoImporterGrowth('S, second sync', seen);
  }, 400_000);
});

// ---- A declaration that only moves: the readers of its name ----

/**
 * INFRA-6812 R9 PR b2 (L7HeapSel): a line inserted above a declaration changes only its ID and
 * positions. On Legion's c-r6 edit 69% of the 1,401,055 selected producers were selected only
 * through `name`, `qualified` and `lower-name` keys whose candidates changed in nothing else, and
 * none of those producers had an answer in the edited files (Job
 * infra-6812-t2b-legion-read-timing-rwgs8, UID 4ccc29e6-a1bc-4eae-82e8-9e12b03fda36). c.ts reads
 * the name `get`, which a.ts and b.ts declare, and its answer is b.ts:get: the move in a.ts cannot
 * change it, so it must not be selected. d.ts's answer is the moved a.ts:get: it must be selected,
 * and it is, through the `node` posting of its answer.
 */
const movedDeclaration: Record<string, string> = {
  'a.ts': 'export function get() { return 1; }\n',
  'b.ts': 'export function get() { return 2; }\n',
  'c.ts': "import { get } from './b';\nexport function fromB() { return get(); }\n",
  'd.ts': "import { get } from './a';\nexport function fromA() { return get(); }\n",
};
const moveChange = { 'a.ts': '\nexport function get() { return 1; }\n' };
const otherAnswer: NamedReader = { file: 'c.ts', kind: 'calls', name: 'get' };
const movedAnswer: NamedReader = { file: 'd.ts', kind: 'calls', name: 'get' };

/** The producers of each arm that are the named readers, with the addresses that selected them. */
function selectedNamed(run: CaseRun): string[] {
  const arms = [['S', run.schema[0]!], ['U', run.parentBase], ['U pre-seal', run.preSeal]] as const;
  return arms.flatMap(([arm, chosen]) => {
    const producers = new Set(chosen.result.route === 'keyed' ? chosen.result.producers : []);
    return [...run.named.values()].flat().filter(id => producers.has(id))
      .map(id => `arm ${arm}: ${id} ${run.references.get(id)} through ${JSON.stringify(chosen.selectors.get(id))}`);
  });
}

describe.runIf(process.platform === 'linux')('a declaration that only moves selects the readers whose answer it is', () => {
  test('moved declaration: a reader of its name whose answer is in another file is not selected', async () => {
    const run = await runCase({ before: movedDeclaration, change: moveChange, readers: [otherAnswer] });
    expectSameSelection(run);
    // The reader reads the moved declaration's name in P, so only the selection rule keeps it out.
    expectNamedPostings(run, 'name');
    expect(run.parent, 'a fresh index of T against P: the move changes no edge or reference').toEqual(run.fresh);
    expect(selectedNamed(run), 'readers of the name whose answer is b.ts:get').toEqual([]);
    const s = run.schema[0]!.result;
    const moved = [...run.references].filter(([, text]) => text.startsWith('d.ts:') && text.endsWith(':calls:get')).map(([id]) => id);
    expect(moved, 'the reader whose answer is the moved a.ts:get').toHaveLength(1);
    expect(s.route === 'keyed' && s.producers.includes(moved[0]!), `${moved[0]} ${run.references.get(moved[0]!)} is selected: ${
      JSON.stringify(describeProducers(run, s))}`).toBe(true);
    expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
  }, 180_000);

  // Control: the check above can fail. Selected through no posting, the reader whose answer is the
  // moved declaration keeps its edge to the old ID, and the publication refuses that edge
  // (carryIncidentEdges): the sync cannot publish the stale answer.
  test('moved declaration control: unselected, the reader of the moved answer stops the publication', async () => {
    await expect(runCase({ before: movedDeclaration, change: moveChange, readers: [movedAnswer] }, { namedThrough: null }))
      .rejects.toThrow(/^Incident edge \S+ \(\S+ -> \S+, calls\) reaches a node whose answer changed, but no selected producer withdrew it;.*"\d+ d\.ts:2:calls:get"/s);
  }, 180_000);
});

/**
 * Resolution binds a name to the first of its candidates in (file_path, start_line, id) order when
 * nothing else ranks them (QueryBuilder.getNodesByName; findBestMatch keeps the first of equal
 * scores). So a declaration that moves ahead of another of its name in one file takes that name's
 * answer in another file, though the declaration that was the answer keeps its line, its ID and
 * every fact. c.rb's bare `get` reads the name `get`, and Ruby's name match binds it to a.rb's first
 * `get`. The edit moves a.rb's second `get` above the first, which stays on line 2: a fresh index of
 * T answers with the moved one. The reader posted no address of a.rb but `name|get` and the `node` of
 * its answer, which does not change, so only the name key selects it: dropping a name key because its
 * candidates changed only in ID and position must keep their order. The second case gives the two
 * declarations different qualified names; the first gives them the same facts.
 */
const aheadOfName: Record<string, { spec: SelectionCase; parent: string; target: string }> = {
  'same facts': {
    spec: {
      before: { 'a.rb': '\ndef get; 1; end\ndef get; 2; end\n', 'c.rb': 'def use\n  get\nend\n' },
      change: { 'a.rb': 'def get; 2; end\ndef get; 1; end\n' },
      readers: [{ file: 'c.rb', kind: 'calls', name: 'get' }],
      disabledPasses: ['sidekiqEdges'],
    },
    parent: 'a.rb:get@2', target: 'a.rb:get@1',
  },
  'other qualified names': {
    spec: {
      before: { 'a.rb': '\nclass B; def get; 1; end; end\nclass D; def get; 2; end; end\n', 'c.rb': 'def use\n  get\nend\n' },
      change: { 'a.rb': 'class D; def get; 2; end; end\nclass B; def get; 1; end; end\n' },
      readers: [{ file: 'c.rb', kind: 'calls', name: 'get' }],
      disabledPasses: ['sidekiqEdges'],
    },
    parent: 'a.rb:B::get@2', target: 'a.rb:D::get@1',
  },
};

/** The targets of c.rb's `use` calls in `rows`, read with `exactTargets`. */
const useTargets = (rows: GraphRows | undefined) => (rows?.edges ?? []).map(row => JSON.parse(row) as unknown[])
  .filter(([source, kind]) => source === 'c.rb:use' && kind === 'calls').map(([, , target]) => target);

describe.runIf(process.platform === 'linux')('a declaration that moves ahead of another of its name', () => {
  for (const [name, { spec, parent, target }] of Object.entries(aheadOfName)) {
    test(`ahead of its name, ${name}: the reader whose answer it takes is selected`, async () => {
      const run = await runCase(spec, { exactTargets: true });
      expect(useTargets(run.parent), 'the answer in P').toEqual([parent]);
      expect(useTargets(run.fresh), 'the answer in a fresh index of T').toEqual([target]);
      expectSameSelection(run);
      expectNamedReaders(run);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    // Control: the parity check above sees the stale answer. Without the `name` postings, and the
    // `qualified` ones (the reader also reads the names of the candidates' classes), the reader is not
    // selected, keeps the answer it had in P, and a fresh index rejects the sync.
    test(`ahead of its name, ${name} control: without its name and qualified postings the reader keeps its old answer`, async () => {
      const run = await runCase(spec, { exactTargets: true, dropSchemaKinds: ['name', 'qualified'] });
      expectUnselectedRejected(run);
      expect(useTargets(run.published), 'the published answer').toEqual([parent]);
    }, 180_000);
  }
});

/**
 * Kinds whose readers every reachable fixture also selects through other kinds (probe Jobs
 * b2-iface3-probe2a-1 and b2-iface3-probe2b-1). The row lets both arms select the named readers
 * through `kind` only: that kind's posting must select them alone, and the published graph
 * must equal a fresh index of T. Its control lets them be selected through no kind: they are
 * not re-resolved, and the fresh index rejects the sync. No named reader has an edge into a
 * replaced bundle before the change, so the stage's `unselected-incident-edge` refusal cannot
 * hide the control's defect. Other readers are selected as usual.
 */
const namespaceImport: SelectionCase = {
  before: { 'mod.ts': 'export function a() { return 1; }\n', 'use.ts': "import * as ns from './mod';\nexport function u() { return ns.b(); }\n" },
  change: { 'mod.ts': 'export function a() { return 1; }\nexport function b() { return 2; }\n' },
  readers: [{ file: 'use.ts', kind: 'calls', name: 'ns.b' }],
};
const namedImport: SelectionCase = {
  before: { 'mod.ts': 'export function a() { return 1; }\n', 'use.ts': "import { b } from './mod';\nexport function u() { return b(); }\n" },
  change: { 'mod.ts': 'export function a() { return 1; }\nexport function b() { return 2; }\n' },
  readers: [{ file: 'use.ts', kind: 'imports', name: 'b' }, { file: 'use.ts', kind: 'calls', name: 'b' }],
};
// A regular package is added beside a module of the same name: the import moves to the package.
const pythonPackage: SelectionCase = {
  before: { 'shadow.py': 'def action():\n    return 1\n', 'shadow_reader.py': 'import shadow\n\ndef use_shadow():\n    return shadow.action()\n' },
  change: { 'shadow/__init__.py': 'def action():\n    return 2\n' },
  readers: [{ file: 'shadow_reader.py', kind: 'imports', name: 'shadow' }, { file: 'shadow_reader.py', kind: 'calls', name: 'shadow.action' }],
};
// A namespace package directory appears with the module an import names.
const pythonNamespace: SelectionCase = {
  before: { 'reader.py': 'from nsp import mod\n\ndef r():\n    return mod.f()\n', 'other.py': 'def g():\n    return 0\n' },
  change: { 'nsp/mod.py': 'def f():\n    return 1\n' },
  readers: [{ file: 'reader.py', kind: 'imports', name: 'mod' }, { file: 'reader.py', kind: 'calls', name: 'mod.f' }],
};
// A build config declares a package root: the script import resolves into it. The readers post
// the root-set key (the roots fingerprint) and no key of pyproject.toml (L9 census item 7).
const pythonRoots: SelectionCase = {
  before: {
    'pyproject.toml': '[project]\nname = "r"\n', 'pkgs/widgets.py': 'def make():\n    return 1\n',
    'runner.py': 'import widgets\n\n\ndef run():\n    return widgets.make()\n',
  },
  change: { 'pyproject.toml': '[project]\nname = "r"\n\n[tool.setuptools.packages.find]\nwhere = ["pkgs"]\n' },
  readers: [{ file: 'runner.py', kind: 'imports', name: 'widgets' }],
};
const throughRows: Record<string, KindRow> = {
  'graph-file': { kind: 'graph-file', ...namespaceImport },
  'export-name': { kind: 'export-name', ...namedImport },
  source: { kind: 'source', ...namedImport },
  // No 'source-order' row: its reader here was the Python module index fill, which L9 census item 2
  // made post nothing (its lookups post their own keys). The other resolver reads of the project's
  // file list that post it are memos that post it for the reader that fills them (C# global usings,
  // C++ namespace aliases, C feature variants), so no fixture's named readers all post it.
  'python-module-file': { kind: 'python-module-file', ...pythonPackage },
  'python-root-set': { kind: 'python-root-set', ...pythonRoots },
  'python-module-dir': { kind: 'python-module-dir', ...pythonNamespace },
  'python-root-head': {
    kind: 'python-root-head', ...pythonNamespace,
    readers: [{ file: 'reader.py', kind: 'imports', name: 'nsp' }, ...pythonNamespace.readers],
  },
  'python-folder-suffix': { kind: 'python-folder-suffix', ...pythonNamespace, readers: [pythonNamespace.readers[0]!] },
  // A COBOL copybook is added: the COPY statement reads the project's files by node kind
  // (probe b2-iface3-probe3b-1; it also posts scope|project, which c2 deletes).
  'node-kind': {
    kind: 'node-kind',
    before: {
      'prog.cbl': '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROG.\n       DATA DIVISION.\n' +
        '       WORKING-STORAGE SECTION.\n       COPY CUSTREC.\n       PROCEDURE DIVISION.\n           STOP RUN.\n',
    },
    change: { 'copybooks/CUSTREC.cpy': '       01 CUST-REC.\n          05 CUST-ID PIC 9(5).\n' },
    readers: [{ file: 'prog.cbl', kind: 'imports', name: 'CUSTREC' }],
  },
  // package.json now declares a dependency named like a local directory, so the bare import
  // no longer resolves to it. The readers also read the alias config and package.json's text
  // (probe b2-iface3-probe3b-1). L9 (INFRA-6812 item 3): the readers post what the manifest says of
  // the name (declared-package [manifest, name, class]), not `workspace-set ''`, so the edit selects
  // them through the class of `utils` in package.json alone. The file's `imports:utils` reference,
  // named here before, reads no manifest class: its answer stays, and the whole-domain
  // `workspace-set ''` was all that selected it (the published graph matches a fresh index of T).
  'declared-package without a config': {
    kind: 'declared-package',
    before: {
      'package.json': '{"name":"root"}\n', 'utils/index.ts': 'export function u1() { return 1; }\n',
      'use.ts': "import { u1 } from 'utils';\nexport function u() { return u1(); }\n",
    },
    change: { 'package.json': '{"name":"root","dependencies":{"utils":"1.0.0"}}\n' },
    readers: [
      { file: 'use.ts', kind: 'imports', name: 'u1' },
      { file: 'use.ts', kind: 'calls', name: 'u1' },
    ],
  },
  // A workspace member's `main` moves to another file: the readers of the member's name post the
  // derived workspace-fingerprint input operation, whose digest covers the workspace map (the names,
  // folders and entries) and not a version, so only an edit of the map selects them.
  'workspace map': {
    kind: 'input-operation',
    before: {
      'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
      'packages/lib/package.json': '{"name":"lib","version":"1.0.0","main":"index.ts"}\n',
      'packages/lib/index.ts': 'export function lx() { return 1; }\n',
      'packages/lib/alt.ts': 'export function lx() { return 2; }\n',
      'use.ts': "import { lx } from 'lib';\nexport function useLx() { return lx(); }\n",
    },
    change: { 'packages/lib/package.json': '{"name":"lib","version":"1.0.0","main":"alt.ts"}\n' },
    readers: [{ file: 'use.ts', kind: 'imports', name: 'lx' }, { file: 'use.ts', kind: 'calls', name: 'lx' }],
  },
  // The default export names a function mod.ts does not declare until the change: the default
  // import reads mod.ts's nodes of that name (statedDefaultExport, nodesInFileNamed).
  'file-name': {
    kind: 'file-name',
    before: {
      'mod.ts': 'export function one() { return 1; }\nexport default helper;\n',
      'use.ts': "import pick from './mod';\nexport function usePick() { return pick(); }\n",
    },
    change: { 'mod.ts': 'export function one() { return 1; }\nfunction helper() { return 2; }\nexport default helper;\n' },
    readers: [{ file: 'use.ts', kind: 'calls', name: 'pick' }],
  },
  // tsconfig.json's baseUrl maps the bare import to the local utils/ until package.json declares a
  // package of that name (resolveFromOwnConfig reads isDeclaredPackage).
  'declared-package': {
    kind: 'declared-package',
    before: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}\n', 'package.json': '{"name":"root"}\n',
      'utils/index.ts': 'export function u1() { return 1; }\n',
      'use.ts': "import { u1 } from 'utils';\nexport function u() { return u1(); }\n",
    },
    change: { 'package.json': '{"name":"root","dependencies":{"utils":"1.0.0"}}\n' },
    readers: [{ file: 'use.ts', kind: 'imports', name: 'utils' }],
  },
  // The only declaration of the name moves out of a __mocks__ directory: production code, which
  // reads the graph without manual mocks (mocklessContextFor), now sees it. c2's D4 deletes the
  // ('manual-mocks', '') posting (manualMockNames: no answer depends on the mock set): a name
  // enters or leaves the mock list only when a mock node of that name changes, which touches the
  // name keys the reader's lookup posted, so the reader is selected through `name` alone.
  'name, a declaration leaves __mocks__': {
    kind: 'name',
    before: {
      'lib/__mocks__/helper.js': 'function helper() { return 1; }\n',
      'app/use.js': 'export function go() { return helper(); }\n',
    },
    change: { 'lib/__mocks__/helper.js': null, 'lib/helper.js': 'function helper() { return 1; }\n' },
    readers: [{ file: 'app/use.js', kind: 'calls', name: 'helper' }],
  },
  // A named class expression becomes what its CommonJS module exports, so the class is read as a
  // declaration (classExpressions). Its node keeps its line, column and text.
  'class-expressions': {
    kind: 'class-expressions',
    before: {
      'cx.js': 'const H =\nclass Inner {\n  run() { return 1; }\n};\n',
      'use.js': "const Inner = require('./cx');\nfunction go() { return new Inner(); }\nmodule.exports = go;\n",
    },
    change: { 'cx.js': 'module.exports =\nclass Inner {\n  run() { return 1; }\n};\n' },
    readers: [{ file: 'use.js', kind: 'instantiates', name: 'Inner' }],
  },
  // The import's module file is added: the resolver probed helper.ts (path-exists) through a
  // resolver input (input-operation). Expected red b3 (EXPECTED_RED).
  'path-exists': { kind: 'path-exists', ...cases['file addition through an import']!, readers: [{ file: 'main.ts', kind: 'imports', name: './helper' }] },
  'input-operation': {
    kind: 'input-operation', ...cases['file addition through an import']!, readers: [{ file: 'main.ts', kind: 'imports', name: './helper' }],
  },
};

describe.runIf(process.platform === 'linux')('a posting kind that shares its readers selects them alone', () => {
  for (const [name, row] of Object.entries(throughRows)) {
    test(`kind ${name} alone`, async () => {
      const run = await runCase(row, { namedThrough: row.kind });
      expectNamedPostings(run, row.kind);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedOnlyThrough(run, row.kind);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    test(`kind ${name} alone control: selected through no kind, a fresh index rejects the sync`, async () => {
      expectUnselectedRejected(await runCase(row, { namedThrough: null }));
    }, 180_000);
  }
});

// ---- Hierarchy reads: extends, supertype, supertype-name, hierarchy-visibility ----

const hierarchyClasses = {
  'a.ts': 'export class A {\n  m() { return 1; }\n}\n',
  'a2.ts': 'export class A2 {\n  m() { return 2; }\n}\n',
};

/**
 * A change of a type's supertype edges that a reader sees only through a supertype walk
 * (repair plan section 6 kind table: `extends`, `supertype`, `supertype-name` and
 * `hierarchy-visibility` keys come from changed node IDs and the hierarchy feed). Arm S's sync
 * also re-runs the readers planHierarchyVisibility finds while its batches run; T3's base update
 * has only selectChangedReaders. So the readers must be among the shared selection's producers in
 * both arms, and the sync with the visibility plan's readers withheld must still equal a fresh
 * index of T.
 */
const bindingBase = {
  'a.ts': 'export class A {\n  m() { return 1; }\n}\n', 'z.ts': 'export class A {\n  m() { return 2; }\n}\n',
  'b.ts': "import { A as Base } from './a';\nexport class B extends Base {}\n",
};
const bindingChange = { 'b.ts': "import { A as Base } from './z';\nexport class B extends Base {}\n" };
const bindingReader = (from: string) => `import { B } from '${from}';\nexport class C extends B {\n  s() { return super.m(); }\n}\n`;

const javaBinding = {
  'p/A.java': 'package p;\n\npublic class A {\n  public int m() { return 1; }\n}\n',
  'q/A.java': 'package q;\n\npublic class A {\n  public int m() { return 2; }\n}\n',
  'r/B.java': 'package r;\n\nimport p.A;\n\npublic class B extends A {}\n',
};
const javaBindingChange = { 'r/B.java': 'package r;\n\nimport q.A;\n\npublic class B extends A {}\n' };
// Java's framework synthesis passes make every Java sync fall back (c3); these cases test selection.
const JAVA_SYNTHESIS_PASSES = ['rnEventEdgesList', 'rnXPlatEdges', 'springEdges'];

const hierarchyCases: Record<string, SelectionCase> = {
  // The class a re-export names changes; b.ts, which extends it, does not change.
  'extends target through a re-export': {
    before: {
      ...hierarchyClasses,
      'base.ts': "export { A as Base } from './a';\n",
      'b.ts': "import { Base } from './base';\nexport class B extends Base {\n  s() { return super.m(); }\n}\n",
    },
    change: { 'base.ts': "export { A2 as Base } from './a2';\n" },
    readers: [{ file: 'b.ts', kind: 'calls', name: 'm' }],
  },
  // B's extends clause keeps its text and its node, but its import now names another class.
  // The reader is in a third file and walks C, then B.
  'extends target through an import alias': {
    before: {
      ...hierarchyClasses,
      'b.ts': "import { A as Base } from './a';\nexport class B extends Base {}\n",
      'c.ts': "import { B } from './b';\nexport class C extends B {\n  s() { return super.m(); }\n}\n",
    },
    change: { 'b.ts': "import { A2 as Base } from './a2';\nexport class B extends Base {}\n" },
    readers: [{ file: 'c.ts', kind: 'calls', name: 'm' }],
  },
  // B keeps `extends Base` and its node; the import now binds Base to the class of the same name in
  // another module (a same-length edit). The reader walks B from a subclass in a third file. (Two
  // classes of one module, `A` to `Z` from './a', change no reader's answer in a fresh index:
  // their controls could not fail, b2-iface4-onb1-hier-1.)
  'extends target through a changed import binding': {
    before: { ...bindingBase, 'c.ts': bindingReader('./b') },
    change: bindingChange,
    readers: [{ file: 'c.ts', kind: 'calls', name: 'm' }],
  },
  // The same edit; the subclass imports B through a barrel, so it reads no file the edit replaced.
  'extends target through a changed import binding, barrel': {
    before: { ...bindingBase, 'index.ts': "export { B } from './b';\n", 'c.ts': bindingReader('./index') },
    change: bindingChange,
    readers: [{ file: 'c.ts', kind: 'calls', name: 'm' }],
  },
  // The same edit; the reader is two subclasses below B.
  'extends target through a changed import binding, two levels': {
    before: {
      ...bindingBase, 'c.ts': "import { B } from './b';\nexport class C extends B {}\n",
      'd.ts': "import { C } from './c';\nexport class D extends C {\n  s() { return super.m(); }\n}\n",
    },
    change: bindingChange,
    readers: [{ file: 'd.ts', kind: 'calls', name: 'm' }],
  },
  // The same edit; no class extends B, so no subclass producer can be selected. The reader calls
  // the inherited member on an instance of B.
  'extends target through a changed import binding, no subclass': {
    before: { ...bindingBase, 'c.ts': "import { B } from './b';\nexport function f() {\n  return new B().m();\n}\n" },
    change: bindingChange,
    readers: [{ file: 'c.ts', kind: 'calls', name: 'new B().m' }],
  },
  // The same edit and no subclass; the reader calls the inherited member through a typed parameter.
  'extends target through a changed import binding, typed parameter': {
    before: { ...bindingBase, 'c.ts': "import { B } from './b';\nexport function f(b: B) {\n  return b.m();\n}\n" },
    change: bindingChange,
    readers: [{ file: 'c.ts', kind: 'calls', name: 'b.m' }],
  },
  // The same edit in Java: B.java keeps `extends A` and imports another A. C is in B's package,
  // so it names B with no import. (A call on `new B()` or on a parameter typed B keeps its answer
  // in a fresh index, so such a case cannot fail: b2-iface4-onb1-hier-1, b2-iface4-onb1-m-1.)
  'extends target through a changed import binding, Java same-package subclass': {
    before: { ...javaBinding, 'r/C.java': 'package r;\n\npublic class C extends B {\n  int f() { return super.m(); }\n}\n' },
    change: javaBindingChange,
    readers: [{ file: 'r/C.java', kind: 'calls', name: 'm' }],
    disabledPasses: JAVA_SYNTHESIS_PASSES,
  },
  // A Java base changes in B.java, and C, in a file the edit leaves alone, extends B. C calls the
  // inherited m bare and on `this`: a fresh index of T answers A2.m for both, where P answered A.m.
  // matchByExactName keeps a method only when isJavaMethodInScope reaches its owner through
  // javaSupertypesOf, which reads B's declaration (`name|B`, `source|p/B.java`). Its per-context
  // memo (JAVA_SUPERS) returns a hit without replaying those reads, so a reader whose walk hits an
  // entry another reference filled posts none (only `name|m`, `node|`, `source|p/C.java`):
  // b2l4-super-probe1, b2l4-super-bare-trace1.
  'inherited call written bare and on this, Java subclass of a changed base': {
    before: {
      'p/A.java': 'package p;\n\npublic class A {\n  public int m() { return 1; }\n}\n',
      'p/A2.java': 'package p;\n\npublic class A2 {\n  public int m() { return 2; }\n}\n',
      'p/B.java': 'package p;\n\npublic class B extends A {}\n',
      'p/C.java': 'package p;\n\npublic class C extends B {\n  int t() { return m(); }\n  int u() { return this.m(); }\n}\n',
    },
    change: { 'p/B.java': 'package p;\n\npublic class B extends A2 {}\n' },
    readers: [{ file: 'p/C.java', kind: 'calls', name: 'm' }],
    disabledPasses: JAVA_SYNTHESIS_PASSES,
  },
};

/** Hierarchy kinds whose readers a hierarchy case selects through that kind alone. */
const hierarchyThroughRows: Record<string, KindRow> = {
  extends: { kind: 'extends', ...hierarchyCases['extends target through a re-export']! },
  'hierarchy-visibility': { kind: 'hierarchy-visibility', ...hierarchyCases['extends target through a re-export']! },
  // A Java class's base changes; a call on a parameter typed B, in a file the edit leaves alone,
  // finds no m on B and walks B's supertypes: resolveMethodOnType asks jvmSupertypeChains
  // (name-matcher.ts:18982), which reads getSupertypeNodes(B) (name-matcher.ts:18878), and the
  // capture posts that read as `supertype|<B>` (dependency-reads.ts:98-100). The answer moves from
  // A.m to A2.m. (`super.m()` in a subclass reads B's source and `name|B` and posts no supertype
  // address: b2l4-select-javast-probe1, b2l4-super-probe1. The C++ row before it never changed its
  // answer: `b.m` is a failed reference in P and in T, b2-iface4-probe8-1, b2l4-super-probe1.)
  supertype: {
    kind: 'supertype',
    before: {
      'p/A.java': 'package p;\n\npublic class A {\n  public int m() { return 1; }\n}\n',
      'p/A2.java': 'package p;\n\npublic class A2 {\n  public int m() { return 2; }\n}\n',
      'p/B.java': 'package p;\n\npublic class B extends A {}\n',
      'p/D.java': 'package p;\n\npublic class D {\n  int f(B b) { return b.m(); }\n}\n',
    },
    change: { 'p/B.java': 'package p;\n\npublic class B extends A2 {}\n' },
    readers: [{ file: 'p/D.java', kind: 'calls', name: 'b.m' }],
    disabledPasses: JAVA_SYNTHESIS_PASSES,
  },
};

/**
 * Repair plan R9, only the work an edit reaches: a body edit in b.ts keeps B's extends clause
 * and every declaration, so the answer of no reader of B's hierarchy changes.
 */
const hierarchyBodyEdit: SelectionCase = {
  before: {
    'a.ts': 'export class A {\n  m() { return 1; }\n}\n',
    'b.ts': "import { A } from './a';\nexport class B extends A {\n  k() { return 1; }\n}\n",
    'c.ts': "import { B } from './b';\nexport class C extends B {\n  s() { return super.m(); }\n}\n",
  },
  change: { 'b.ts': "import { A } from './a';\nexport class B extends A {\n  k() { return 2; }\n}\n" },
  readers: [{ file: 'c.ts', kind: 'calls', name: 'm' }],
};

/** The section 6 hierarchy kinds, left out of a selection to bound what they add. */
const HIERARCHY_KINDS = ['hierarchy', 'extends', 'supertype', 'supertype-name', 'hierarchy-visibility'];

const keyedOnly = (run: CaseRun) => {
  const routes = JSON.stringify(run.routes);
  if (routes !== JSON.stringify([{ route: 'keyed' }])) throw new Error(`the sync did not publish through the keyed patch: ${routes}`);
};
const withheldText = (run: CaseRun) => JSON.stringify(run.withheld.map(id => `${id} ${run.references.get(id)}`));

describe.runIf(process.platform === 'linux')('hierarchy reads select their readers through both sources', () => {
  for (const [name, row] of Object.entries(hierarchyCases)) {
    test(`hierarchy ${name}`, async () => {
      const run = await runCase(row);
      keyedOnly(run);
      expect(run.published, 'arm S: the published graph against a fresh index of T').toEqual(run.fresh);
      expectSameSelection(run);
      expectNamedReaders(run);
    }, 180_000);

    test(`hierarchy ${name}, visibility plan withheld`, async () => {
      const run = await runCase(row, { withholdVisibilityReaders: true });
      keyedOnly(run);
      expectSameSelection(run);
      expect(run.published, `the published graph against a fresh index of T; readers only the visibility plan found: ${withheldText(run)}`)
        .toEqual(run.fresh);
    }, 180_000);

    // The case's control: its named readers' answers change, so a sync that re-runs none of them
    // publishes a graph a fresh index of T rejects.
    test(`hierarchy ${name} control: visibility plan withheld, selected through no kind, a fresh index rejects the sync`, async () => {
      expectUnselectedRejected(await runCase(row, { namedThrough: null, withholdVisibilityReaders: true }));
    }, 180_000);
  }

  test('hierarchy body edit beside an unchanged extends clause selects no hierarchy reader', async () => {
    const run = await runCase(hierarchyBodyEdit);
    expectSameSelection(run);
    const s = run.schema[0]!.result;
    const producers = s.route === 'keyed' ? describeProducers(run, s) : [];
    for (const ids of run.named.values()) {
      for (const id of ids) expect(producers, `hierarchy reader ${id} ${run.references.get(id)} is not selected`).not.toContain(`${id} ${run.references.get(id)}`);
    }
    // Bound: the hierarchy keys add no producer to the selection made without them.
    const without = await runCase(hierarchyBodyEdit, { dropSchemaKinds: HIERARCHY_KINDS });
    const bound = without.schema[0]?.result;
    expect(producers, 'producers against the selection without the hierarchy kinds')
      .toEqual(bound?.route === 'keyed' ? describeProducers(without, bound) : []);
    keyedOnly(run);
    expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
  }, 180_000);

  for (const [name, row] of Object.entries(hierarchyThroughRows)) {
    test(`kind ${name} alone, visibility plan withheld`, async () => {
      const run = await runCase(row, { namedThrough: row.kind, withholdVisibilityReaders: true });
      // A reader that posts no address of the row's kind in P cannot be selected through it alone.
      expectNamedPostings(run, row.kind);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedOnlyThrough(run, row.kind);
      keyedOnly(run);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    test(`kind ${name} alone control: visibility plan withheld, selected through no kind, a fresh index rejects the sync`, async () => {
      expectUnselectedRejected(await runCase(row, { namedThrough: null, withholdVisibilityReaders: true }));
    }, 180_000);
  }
});

// ---- Reads a supertype walk or a deferred pass makes: node, hierarchy, deferred-member-file, supertype-name ----

/**
 * Kinds whose readers walk a type's supertypes, in the batches or in the deferred `this.<member>`
 * pass. As for hierarchyThroughRows, arm S's sync withholds the readers planHierarchyVisibility
 * finds, so the shared selection alone must re-run them (T3's base update has nothing else), and
 * the named readers are selected through `kind` only in both arms. Each control lets them be
 * selected through no kind: no named reader has an edge into a replaced bundle in P, so the sync
 * stays keyed and a fresh index of T rejects it.
 */
const inheritedMember: SelectionCase = {
  before: {
    'p.ts': 'export class P {\n  other() { return 0; }\n}\n',
    'c.ts': "import { P } from './p';\nexport class C extends P {\n  run(on: (f: () => number) => void) { on(this.handle); }\n}\n",
    // A declaration of the name elsewhere, so the reference is not dropped as an absent name.
    'q.ts': 'export function handle() { return 0; }\n',
  },
  change: { 'p.ts': 'export class P {\n  other() { return 0; }\n  handle() { return 1; }\n}\n' },
  readers: [{ file: 'c.ts', kind: 'function_ref', name: 'this.handle' }],
};
const walkedRows: Record<string, KindRow> = {
  // `super.m()` reads the superclass node through getSuperclassNodes; A gains m and changes its end line.
  node: {
    kind: 'node',
    before: {
      'base.js': 'export class A {\n  k() { return 0; }\n}\n',
      'child.js': "import { A } from './base';\nexport class B extends A {\n  s() { return super.m(); }\n}\n",
    },
    change: { 'base.js': 'export class A {\n  k() { return 0; }\n  m() { return 1; }\n}\n' },
    readers: [{ file: 'child.js', kind: 'calls', name: 'm' }],
  },
  // `this.handle` is no member of C: the deferred pass walks C's supertypes (`hierarchy`) and reads
  // each supertype's members in its file (`deferred-member-file`); P gains handle.
  hierarchy: { kind: 'hierarchy', ...inheritedMember },
  'deferred-member-file': { kind: 'deferred-member-file', ...inheritedMember },
  // `this.m()` binds by scope (matchEnclosingScopeMember, reached with two or more candidates: Q's
  // and R's m). No class on C's extends edges declares m, so the walk goes on by name and reads the
  // supertype names of C and B (getSupertypes). B's extends clause moves to a new A2 that declares m.
  'supertype-name': {
    kind: 'supertype-name',
    before: {
      'a.ts': 'export class A {\n  k() { return 0; }\n}\n',
      'b.ts': "import { A } from './a';\nexport class B extends A {}\n",
      'c.ts': "import { B } from './b';\nexport class C extends B {\n  s() { return this.m(); }\n}\n",
      'q.ts': 'export class Q {\n  m() { return 8; }\n}\n', 'r.ts': 'export class R {\n  m() { return 9; }\n}\n',
    },
    change: {
      'a2.ts': 'export class A2 {\n  m() { return 2; }\n}\n',
      'b.ts': "import { A2 } from './a2';\nexport class B extends A2 {}\n",
    },
    readers: [{ file: 'c.ts', kind: 'calls', name: 'm' }],
  },
};

describe.runIf(process.platform === 'linux')('a supertype walk or a deferred read selects its readers alone', () => {
  for (const [name, row] of Object.entries(walkedRows)) {
    test(`kind ${name} alone, visibility plan withheld`, async () => {
      const run = await runCase(row, { namedThrough: row.kind, withholdVisibilityReaders: true });
      expectNamedPostings(run, row.kind);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedOnlyThrough(run, row.kind);
      keyedOnly(run);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    test(`kind ${name} alone control: visibility plan withheld, selected through no kind, a fresh index rejects the sync`, async () => {
      expectUnselectedRejected(await runCase(row, { namedThrough: null, withholdVisibilityReaders: true }));
    }, 180_000);
  }
});

// ---- ANSWER_FIELDS, derived from resolver answers ----

/** Spec item S-f: the facts that name a declaration. A change to one makes it a different declaration. */
const IDENTITY = new Set(['id', 'kind', 'name', 'qualified_name', 'file_path']);

/** The columns of the `nodes` table this engine creates. */
function nodeColumns(): Array<{ name: string; type: string; notnull: boolean }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-node-columns-'));
  try {
    const connection = DatabaseConnection.initialize(path.join(directory, 'columns.db'));
    try {
      return (connection.getDb().prepare('PRAGMA table_info(nodes)').all() as Array<Record<string, unknown>>)
        .map(row => ({ name: String(row.name), type: String(row.type).toUpperCase(), notnull: Number(row.notnull) === 1 }));
    } finally { connection.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
const NODE_COLUMNS = nodeColumns();

/**
 * One project, one fixture per resolver read that a node fact decides. Names are
 * distinct per language, so one answer stands for one read.
 */
const corpus: Record<string, string> = {
  // Nested and top-level declarations of one name: the enclosing range decides.
  'ts/shadow.ts': 'export function tsShadow() { return 0; }\nexport function tsOuter() {\n  function tsShadow() { return 1; }\n  return tsShadow();\n}\nexport function tsOther() {\n  return tsShadow();\n}\n',
  // The same on one line: the columns decide.
  'ts/oneline.ts': 'export function tsLineOuter() { function tsLineHelper() { return 1; } return tsLineHelper(); } export function tsLineHelper() { return 2; } export function tsLineOther() { return tsLineHelper(); }\n',
  // The receiver's declared type, read from the caller's signature.
  'ts/receiver.ts': 'export class TsFoo { tsBar() { return 1; } }\nexport class TsBaz { tsBar() { return 2; } }\nexport function tsUse(x: TsFoo) { return x.tsBar(); }\n',
  // An import of a name its module does not export.
  'ts/hidden.ts': 'function tsHidden() { return 1; }\nexport function tsShown() { return 2; }\n',
  'ts/importer.ts': "import { tsHidden, tsShown } from './hidden';\nexport function tsImporter() { return tsHidden() + tsShown(); }\n",
  // A super call from a static and from an instance member.
  'ts/statics.ts': 'export class TsA {\n  static tsM() { return 1; }\n  tsM() { return 2; }\n}\nexport class TsB extends TsA {\n  static tsS() { return super.tsM(); }\n  tsI() { return super.tsM(); }\n}\n',
  // A super call skips an abstract declaration.
  'ts/abstract.ts': 'export class TsGrand { tsRun() { return 1; } }\nexport abstract class TsParent extends TsGrand { abstract tsRun(): number; }\nexport class TsChild extends TsParent { tsRun() { return super.tsRun(); } }\n',
  // A script's global declaration, seen from a module.
  'ts/global-script.ts': 'function tsGlobalWord() { return 1; }\n',
  'ts/global-user.ts': 'export function tsGlobalUser() { return tsGlobalWord(); }\n',
  'java/JGrand.java': 'class JGrand { int jRun() { return 1; } }\n',
  'java/JParent.java': 'abstract class JParent extends JGrand { abstract int jRun(); }\n',
  'java/JChild.java': 'class JChild extends JParent { int jRun() { return super.jRun(); } }\n',
  // A record's implicit accessor is not reached by a name-only guess from another file.
  'java/jp/JPoint.java': 'package jp;\n\npublic record JPoint(int jx, int jy) {}\n',
  'java/jp/JOther.java': 'package jp;\n\nimport java.util.List;\nimport org.lib.Result;\n\npublic class JOther {\n  void jGuess(List<Object> points) { points.forEach(point -> point.jx()); }\n  int jLibrary(Result result) { return result.jy(); }\n  int jBare() { return jx(); }\n}\n',
  // A parameter that shadows an import, on one line: the column range decides which call it encloses.
  'ts/sdk.ts': 'export function sdkCheck() { return 1; }\n',
  'ts/import-shadow.ts': "import { sdkCheck } from './sdk';\nexport function shadowA(sdkCheck: () => number) { return sdkCheck(); } export function shadowB() { return sdkCheck(); }\n",
  // A private Kotlin function is local to its file.
  'kt/a.kt': 'package kt\n\nprivate fun ktHelper(): Int = 1\n',
  'kt/b.kt': 'package kt\n\nfun ktCaller(): Int = ktHelper()\n',
  // Kotlin Multiplatform: a reference equally near to each declaration takes the `expect`.
  'kmp/src/androidMain/kotlin/kmp/Plant.kt': 'package kmp\n\nactual fun kmpPlant(): Int = 1\n',
  'kmp/src/commonMain/kotlin/kmp/Plant.kt': 'package kmp\n\nexpect fun kmpPlant(): Int\n',
  'kmp/src/iosMain/kotlin/kmp/Plant.kt': 'package kmp\n\nactual fun kmpPlant(): Int = 2\n',
  'kmp/Use.kt': 'package use\n\nimport kmp.kmpPlant\n\nfun kmpUse(): Int = kmpPlant()\n',
  // The receiver of a call's result is the callee's return type.
  'dart/lib/ret.dart': 'class DartFoo { int dartBar() => 1; }\nclass DartBaz { int dartBar() => 2; }\nDartFoo dartMake() => DartFoo();\nint dartUse() => dartMake().dartBar();\n',
  'py/mod.py': 'py_value = 1\n\n\ndef py_reader():\n    return py_value\n\n\nclass PyBox:\n    py_value = 2\n\n    def py_get(self):\n        return py_value\n',
  'go/main.go': 'package main\n\nfunc goHelper() int { return 1 }\n\nfunc main() { goHelper() }\n',
};

interface AnswerCorpus {
  db: SqliteDatabase;
  references: UnresolvedRef[];
  baseline: string[];
  /** The answers after one mutation of `column`, rolled back. */
  mutate(column: string, update: string): string[];
  /** The answers after `statements` run and `texts` replace those corpus files, all rolled back. */
  mutateWith(statements: string, texts?: Readonly<Record<string, string>>): string[];
  close(): void;
}

let answerCorpus: Promise<AnswerCorpus> | undefined;

function openAnswerCorpus(): Promise<AnswerCorpus> {
  answerCorpus ??= (async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-answer-fields-'));
    writeFiles(root, corpus);
    const graph = await CodeGraph.init(root);
    // Resolution deletes the references it resolves; the raw facts keep every one.
    expect(await graph.indexAll({ captureRawFacts: true })).toMatchObject({ success: true, filesErrored: 0 });
    const db = (graph as unknown as { db: DatabaseConnection }).db.getDb();
    const references = (db.prepare('SELECT * FROM raw_unresolved_refs ORDER BY id').all() as Array<Record<string, unknown>>)
      .map(row => ({
        fromNodeId: String(row.from_node_id), referenceName: String(row.reference_name),
        referenceKind: row.reference_kind as UnresolvedRef['referenceKind'], line: Number(row.line), column: Number(row.col),
        candidates: typeof row.candidates === 'string' ? JSON.parse(row.candidates) as string[] : undefined,
        filePath: String(row.file_path), language: row.language as UnresolvedRef['language'], rowId: Number(row.id),
      }));
    // Every answer from a fresh query builder and resolver, so no cache outlives a mutation.
    const answers = (): string[] => {
      const resolver = new ReferenceResolver(root, new QueryBuilder(db));
      resolver.initialize([]);
      clearNameMatcherMemos((resolver as unknown as { context: ResolutionContext }).context);
      return references.map(ref => {
        try {
          const resolved = resolver.resolveOne(ref);
          return JSON.stringify(resolved && [resolved.targetNodeId, resolved.resolvedBy, resolved.edgeKind ?? null, resolved.confidence]);
        } catch (error) {
          return `throws ${error instanceof Error ? error.message : String(error)}`;
        }
      });
    };
    return {
      db, references, baseline: answers(),
      mutate(column, update) {
        db.exec('SAVEPOINT answer_field');
        try {
          db.exec(`CREATE TEMP TABLE IF NOT EXISTS answer_field_values (r INTEGER PRIMARY KEY, v);
            DELETE FROM answer_field_values;
            INSERT INTO answer_field_values SELECT rowid, ${column} FROM nodes;`);
          db.exec(`UPDATE nodes SET ${column} = ${update}`);
          return answers();
        } finally {
          db.exec('ROLLBACK TO answer_field; RELEASE answer_field');
        }
      },
      mutateWith(statements, texts = {}) {
        db.exec('SAVEPOINT answer_field');
        try {
          // The statements may rename a node ID that other rows reference: check the
          // references once they have all run, and refuse a rename that left one behind.
          db.exec('PRAGMA defer_foreign_keys = ON');
          db.exec(statements);
          const dangling = db.prepare('PRAGMA foreign_key_check').all();
          if (dangling.length) throw new Error(`the mutation left references to no row: ${JSON.stringify(dangling.slice(0, 4))}`);
          for (const [file, text] of Object.entries(texts)) fs.writeFileSync(path.join(root, file), text);
          return answers();
        } finally {
          for (const file of Object.keys(texts)) fs.writeFileSync(path.join(root, file), corpus[file]!);
          db.exec('ROLLBACK TO answer_field; RELEASE answer_field');
        }
      },
      close() {
        graph.close();
        fs.rmSync(root, { recursive: true, force: true });
      },
    };
  })();
  return answerCorpus;
}

/** Mutations that need no knowledge of the column: by declared type only. */
function mutations(column: { name: string; type: string; notnull: boolean }): string[] {
  const rotate = `(SELECT v FROM answer_field_values WHERE r = coalesce(
    (SELECT min(r) FROM answer_field_values WHERE r > nodes.rowid), (SELECT min(r) FROM answer_field_values)))`;
  const own = column.type.includes('INT')
    ? [`${column.name} + 7`, '0', '1']
    : ["'mutated'", "''"];
  return [rotate, ...own, ...(column.notnull ? [] : ['NULL'])];
}

/** The references whose answer differs from the baseline, named for a reader. */
function changedAnswers(corpusRun: AnswerCorpus, answers: readonly string[]): string[] {
  return corpusRun.references.flatMap((ref, i) => answers[i] === corpusRun.baseline[i] ? []
    : [`${ref.filePath}:${ref.line}:${ref.referenceKind}:${ref.referenceName} ${corpusRun.baseline[i]} -> ${answers[i]}`]);
}

describe('ANSWER_FIELDS are the node facts that decide a resolver answer', () => {
  test('control: answers are stable, and an identity mutation changes them', async () => {
    const run = await openAnswerCorpus();
    expect(run.references.length, 'references in the corpus').toBeGreaterThan(20);
    const resolved = run.baseline.filter(answer => answer !== 'null').length;
    expect(resolved, `resolved references: ${JSON.stringify(run.baseline)}`).toBeGreaterThan(10);
    expect(run.mutate('updated_at', 'updated_at'), 'an identical update keeps every answer').toEqual(run.baseline);
    expect(changedAnswers(run, run.mutate('name', "name || '_mutated'")).length, 'renaming every node').toBeGreaterThan(0);
  }, 180_000);

  test('every ANSWER_FIELDS member is a nodes column outside the identity facts', () => {
    const columns = new Set(NODE_COLUMNS.map(column => column.name));
    expect(selection.ANSWER_FIELDS.filter(field => !columns.has(field) || IDENTITY.has(field))).toEqual([]);
  });

  test.each(NODE_COLUMNS.filter(column => !IDENTITY.has(column.name)).map(column => [column.name, column] as const))(
    'column %s is listed exactly when it decides an answer', async (_name, column) => {
      const run = await openAnswerCorpus();
      const changed: Record<string, string[]> = {};
      for (const update of mutations(column)) {
        const differences = changedAnswers(run, run.mutate(column.name, update));
        if (differences.length) changed[update.replace(/\s+/g, ' ')] = differences.slice(0, 4);
      }
      const decides = Object.keys(changed).length > 0;
      const listed = (selection.ANSWER_FIELDS as readonly string[]).includes(column.name);
      expect(decides, `${column.name}: listed in ANSWER_FIELDS ${listed}; answers changed by mutation ${JSON.stringify(changed)}`)
        .toBe(listed);
    }, 180_000);

  // The keyed selection does not select a reader of a name whose candidates changed only in ID and
  // position, unless its answer is one of them (dependency-selection.ts retainChangedCandidateAnswers).
  // That rests on this: a declaration's ID and position never decide the answer of a reference
  // written in another file, except that the answer is that declaration, while the declarations of
  // its file keep their order (the order can decide one: 'a declaration that moves ahead of another
  // of its name'). Each file's declarations get new IDs, lines and columns in turn; every reference
  // written elsewhere must keep its answer.
  //
  // The file's text moves with its lines: seven empty lines go above it. A resolver can read a
  // declaration's own line of text (isUnexportedModuleBinding), and a line moved over the text left
  // where it was is a file no edit writes; it changed the answer of ts/importer.ts's tsHidden (Job
  // infra-6812-r9-public-l9mem2-nk-inv-2-7vj4f, UID dd816ced-c892-47f0-95a8-7a1f98d3c869). Columns move
  // in the index alone.
  const MOVED = '#moved';
  const moveFiles = (files: readonly string[]): [string, Record<string, string>] => {
    const where = `file_path IN (${files.map(file => `'${file}'`).join(', ')})`;
    return [`
    UPDATE edges SET source = source || '${MOVED}' WHERE source IN (SELECT id FROM nodes WHERE ${where});
    UPDATE edges SET target = target || '${MOVED}' WHERE target IN (SELECT id FROM nodes WHERE ${where});
    UPDATE unresolved_refs SET from_node_id = from_node_id || '${MOVED}' WHERE from_node_id IN (SELECT id FROM nodes WHERE ${where});
    UPDATE object_members SET owner = owner || '${MOVED}' WHERE owner IN (SELECT id FROM nodes WHERE ${where});
    UPDATE nodes SET id = id || '${MOVED}', start_line = start_line + 7, end_line = end_line + 7,
      start_column = start_column + 3, end_column = end_column + 3 WHERE ${where};`,
    Object.fromEntries(files.map(file => [file, `${'\n'.repeat(7)}${corpus[file]!}`]))];
  };
  const sameAnswer = (answer: string) => answer.split(MOVED).join('');

  test('control: moving every file\'s declarations changes answers', async () => {
    const run = await openAnswerCorpus();
    const answers = run.mutateWith(...moveFiles(Object.keys(corpus))).map(sameAnswer);
    expect(changedAnswers(run, answers).length, 'declarations moved in the reference\'s own file').toBeGreaterThan(0);
  }, 180_000);

  test('a declaration\'s ID and position never decide an answer in another file while its file keeps their order', async () => {
    const run = await openAnswerCorpus();
    const files = [...new Set(run.references.map(ref => ref.filePath))];
    expect(files.length, 'files with references').toBeGreaterThan(10);
    const changed: string[] = [];
    for (const file of Object.keys(corpus)) {
      const answers = run.mutateWith(...moveFiles([file])).map(sameAnswer);
      changed.push(...changedAnswers(run, answers).filter(text => !text.startsWith(`${file}:`)).map(text => `${file} moved: ${text}`));
    }
    expect(changed).toEqual([]);
  }, 180_000);
});

// ---- Posting kinds outside the section 6 table: framework-set, project-package-inventory ----

/**
 * Repair plan section 10, seventeenth change log: the resolver posts kinds the kind table does not
 * list. Each row changes what one of them answers for a named reader. (The third, ('scope',
 * 'deferred'), is gone: c2's D4 deletes it, and the deferred pass's reader of its row, `this.handle`
 * in inheritedMember, posts `deferred-member-file|p.ts`, the walkedRows row `deferred-member-file`.) Both arms may select
 * the named readers only through `through` (a kind, or one `kind|key` address), and the published
 * graph must equal a fresh index of T. Each control selects them through no posting: they are not
 * re-resolved, the sync stays keyed, and the fresh index rejects it.
 */
interface PostedRow extends SelectionCase {
  /** The kind, or the one `kind|key` address, whose posting alone selects the named readers. */
  through: string;
  /** As for walkedRows: arm S re-runs only the readers the shared selection returns. */
  withholdVisibilityReaders?: boolean;
}

/** Whether a posted address (`kind|key`) is `through`: that address, or any address of that kind. */
const isThrough = (address: string, through: string) =>
  through.includes('|') ? address === through : address.startsWith(`${through}|`);

// Django is detected once manage.py or a setup.py that names it exists; before, python's framework
// set is empty. Two classes are named Article: name matching alone takes lib/article.py's, and
// Django's resolver prefers the one under models/ (djangoResolver.resolve, MODEL_DIRS), so the call's
// target changes. With one class both answers were the same class (Job b2l4-kinds6b-red-4: its
// control failed).
const djangoArticles: Pick<SelectionCase, 'before' | 'readers'> = {
  before: {
    'models/article.py': 'class Article:\n    pass\n', 'lib/article.py': 'class Article:\n    pass\n',
    'app/views.py': 'def show():\n    return Article()\n',
  },
  readers: [{ file: 'app/views.py', kind: 'calls', name: 'Article' }],
};

const postedRows: Record<string, PostedRow> = {
  // A framework with no `extract` for the reader's language, so that only the framework-set posting
  // can select the reader: for one with an `extract` (Django, djangoArticles), the
  // keyed patch re-extracts every file of its languages (frameworkChangeFiles), the reader's file
  // among them, and the control below could not fail. Vue is detected once a .vue file exists and has
  // no `extract`. With it, `defineProps()` in comp.ts is a compiler macro; without it the call
  // resolves by name to lib/macros.ts. Vue's template synthesis pass posts no scoped reads yet and
  // leaves the keyed route first (c3), so it is off for the case.
  'framework-set': {
    through: 'framework-set',
    before: {
      'src/comp.ts': 'export function setup() {\n  return defineProps();\n}\n',
      'src/lib/macros.ts': 'export function defineProps(): number { return 1; }\n',
    },
    change: { 'src/App.vue': '<template>\n  <div></div>\n</template>\n' },
    readers: [{ file: 'src/comp.ts', kind: 'calls', name: 'defineProps' }],
    disabledPasses: ['vueEdges'],
  },
  // node_modules/foo is installed, so the bare import is out of the repository until a package of the
  // project's own takes the name: lib/package.json is renamed to foo (isInstalledPackage reads
  // projectPackageNames, the names of the package.json files above the indexed files).
  'project-package-inventory': {
    through: 'project-package-inventory',
    before: {
      'package.json': '{"name":"root"}\n',
      'lib/package.json': '{"name":"lib"}\n', 'lib/index.ts': 'export function x() { return 1; }\n',
      'node_modules/foo/package.json': '{"name":"foo"}\n', 'node_modules/foo/index.js': 'exports.x = function x() { return 2; };\n',
      'use.ts': "import { x } from 'foo';\nexport function u() { return x(); }\n",
    },
    change: { 'lib/package.json': '{"name":"foo"}\n' },
    readers: [{ file: 'use.ts', kind: 'calls', name: 'x' }],
  },
  // The same answer through the other input of projectPackageNames: lib/package.json already names
  // foo, but no indexed file is under lib/ until lib/index.ts is added, so lib/ is not read before.
  'project-package-inventory via an indexed directory': {
    through: 'project-package-inventory',
    before: {
      'package.json': '{"name":"root"}\n', 'lib/package.json': '{"name":"foo"}\n',
      'node_modules/foo/package.json': '{"name":"foo"}\n', 'node_modules/foo/index.js': 'exports.x = function x() { return 2; };\n',
      'use.ts': "import { x } from 'foo';\nexport function u() { return x(); }\n",
    },
    change: { 'lib/index.ts': 'export function x() { return 1; }\n' },
    readers: [{ file: 'use.ts', kind: 'calls', name: 'x' }],
  },
};

/** Each named reader posted an address that is `through` in P; a failure names what each posted. */
function expectPostedThrough(run: CaseRun, through: string): void {
  const missing: string[] = [];
  for (const [reader, ids] of run.named) {
    if (ids.length === 0) {
      throw new Error(`the fixture names ${reader}, which is not a reference of P: ${JSON.stringify([...run.references.values()])}`);
    }
    for (const id of ids) {
      const posted = run.postings.get(id) ?? [];
      if (!posted.some(address => isThrough(address, through))) missing.push(`${id} ${run.references.get(id)} ${JSON.stringify(posted)}`);
    }
  }
  if (missing.length) throw new Error(`named readers that post no ${through} address in P: ${JSON.stringify(missing)}`);
}

/** Each named reader is selected in both arms, and only through addresses that are `through`. */
function expectSelectedThrough(run: CaseRun, through: string): void {
  for (const ids of run.named.values()) {
    for (const id of ids) {
      for (const [arm, selectors] of [['S', run.schema[0]!.selectors], ['U', run.parentBase.selectors], ['U pre-seal', run.preSeal.selectors]] as const) {
        const addresses = selectors.get(id) ?? [];
        expect(addresses.length > 0 && addresses.every(address => isThrough(address, through)),
          `arm ${arm}: the addresses that select ${id} ${run.references.get(id)} (${JSON.stringify(addresses)}) are ${through}`).toBe(true);
      }
    }
  }
}

/** P's rows and a fresh index of T's rows at the named readers' sites: edges from that line of their file, and the references. */
function namedSiteRows(run: CaseRun, rows: GraphRows): GraphRows {
  const sites = [...run.named.values()].flat().map(id => {
    const [file, line] = (run.references.get(id) ?? '').split(':');
    return { file: file!, line: Number(line) };
  });
  return {
    edges: rows.edges.filter(row => {
      const [source, , , line] = JSON.parse(row) as [string, string, string, number];
      return sites.some(site => source.startsWith(`${site.file}:`) && site.line === line);
    }),
    refs: rows.refs.filter(row => {
      const [file, line] = JSON.parse(row) as [string, number];
      return sites.some(site => site.file === file && site.line === line);
    }),
  };
}

/**
 * Arm U alone, in both forms: each named reader is a producer, selected only through `through`, and
 * every `through` address it posted in P is touched. Both forms return the same producers and keys.
 */
function expectParentBaseSelected(run: CaseRun, through: string): void {
  const forms = [['sealed', run.parentBase], ['pre-seal', run.preSeal]] as const;
  for (const [form, arm] of forms) {
    const u = arm.result;
    if (u.route !== 'keyed') throw new Error(`arm U (${form}) refused: ${String(u.refusal)}`);
    const touched = keyText(u.touchedKeys);
    const missing = [...run.named.values()].flat().filter(id => !u.producers.includes(id)).map(id => `${id} ${run.references.get(id)}`);
    if (missing.length) {
      throw new Error(`arm U (${form}): named readers missing from producers: ${JSON.stringify(missing)}; ` +
        `producers ${JSON.stringify(describeProducers(run, u))}; touched ${through} keys ` +
        `${JSON.stringify(touched.filter(key => isThrough(key, through)))}`);
    }
    for (const id of [...run.named.values()].flat()) {
      const addresses = arm.selectors.get(id) ?? [];
      expect(addresses.every(address => isThrough(address, through)),
        `arm U (${form}): the addresses that select ${id} ${run.references.get(id)} (${JSON.stringify(addresses)}) are ${through}`).toBe(true);
      for (const address of (run.postings.get(id) ?? []).filter(posted => isThrough(posted, through))) {
        expect(touched, `arm U (${form}): touched keys`).toContain(address);
      }
    }
  }
  const [sealed, preSeal] = [run.parentBase.result, run.preSeal.result];
  if (sealed.route !== 'keyed' || preSeal.route !== 'keyed') return;
  expect(describeProducers(run, preSeal), 'arm U producers, pre-seal against sealed').toEqual(describeProducers(run, sealed));
  expect(keyText(preSeal.touchedKeys), 'arm U touched keys, pre-seal against sealed').toEqual(keyText(sealed.touchedKeys));
}

describe.runIf(process.platform === 'linux')('a posting kind outside the kind table selects its reader alone', () => {
  for (const [name, row] of Object.entries(postedRows)) {
    const visibility = row.withholdVisibilityReaders ? { withholdVisibilityReaders: true } : {};
    test(`posted ${name} alone`, async () => {
      const run = await runCase(row, { namedThrough: row.through, ...visibility });
      expectPostedThrough(run, row.through);
      expectSameSelection(run);
      expectNamedReaders(run);
      expectSelectedThrough(run, row.through);
      keyedOnly(run);
      expect(run.published, 'the published graph against a fresh index of T').toEqual(run.fresh);
    }, 180_000);

    test(`posted ${name} alone control: selected through no posting, a fresh index rejects the sync`, async () => {
      expectUnselectedRejected(await runCase(row, { namedThrough: null, ...visibility }));
    }, 180_000);
  }
  // T3's base update has no keyed patch, so arm U alone must select the readers whose resolving
  // framework set changes. The named reader's answer at its site differs between P and a fresh index of T,
  // so a base update that leaves it unselected keeps P's answer and differs from a fresh index.
  test('posted framework-set alone in arm U', async () => {
    const row = postedRows['framework-set']!;
    const run = await runCase(row, { namedThrough: row.through, parentBaseOnly: true });
    expectPostedThrough(run, row.through);
    expectParentBaseSelected(run, row.through);
    expect(namedSiteRows(run, run.fresh), "the named readers' answers in a fresh index of T against P")
      .not.toEqual(namedSiteRows(run, run.parent));
  }, 180_000);

  test('posted framework-set alone in arm U control: selected through no posting, a fresh index of T differs from P', async () => {
    const run = await runCase(postedRows['framework-set']!, { namedThrough: null, parentBaseOnly: true });
    for (const [form, arm] of [['sealed', run.parentBase], ['pre-seal', run.preSeal]] as const) {
      const producers = new Set(arm.result.route === 'keyed' ? arm.result.producers : []);
      for (const id of [...run.named.values()].flat()) {
        expect(producers.has(id), `arm U (${form}): ${id} ${run.references.get(id)} is selected`).toBe(false);
      }
    }
    expect([...run.named.values()].flat().length, 'named readers in P').toBeGreaterThan(0);
    expect(namedSiteRows(run, run.fresh), "the named readers' answers in a fresh index of T against P")
      .not.toEqual(namedSiteRows(run, run.parent));
  }, 180_000);
});

// ---- A prior overlay that recorded another framework set (D-FS, the prior overlay's side) ----

/**
 * D-FS (L4Kinds6b concern 3): arm S takes the predecessor's framework set from the prior overlay
 * when there is one (replay-dependency-selection.ts:271), while the keyed patch's frameworks check
 * compares the sync's detection with the base's set (replay-dependency-patch.ts:289-290). So a sync
 * can reach selection with a framework change that comes from the prior overlay, not from its own
 * edit. The first sync names Django in setup.py (Django's detection reads setup.py, an indexed
 * source file, so no resolver input witness stops the sync) and publishes an overlay that records
 * Django; the second sync takes it out again, so its detection equals the base's. D2: every
 * publication route writes a keyed-capable predecessor, so the second sync selects over the first
 * overlay, sees the overlay's set as the predecessor's, and re-runs the readers the overlay
 * resolved with Django: it must equal a fresh index of T (P's tree plus app/extra.py).
 */
const plainSetup = "from setuptools import setup\nsetup(name='app')\n";
const recordedFrameworks: SelectionCase = {
  before: { ...djangoArticles.before, 'setup.py': plainSetup },
  change: {
    'setup.py': "from setuptools import setup\nsetup(name='app', install_requires=['django'])\n",
    'app/extra.py': 'def extra():\n    return 1\n',
  },
  readers: djangoArticles.readers,
};

describe.runIf(process.platform === 'linux')('a prior overlay that recorded another framework set', () => {
  test('the next sync selects over the overlay that recorded it', async () => {
    const run = await runCase(recordedFrameworks, { secondChange: { 'setup.py': plainSetup }, readFirstOverlay: true });
    const first = run.firstSync!;
    // The case: the first overlay recorded a set other than P's, and it resolved the named reader
    // otherwise than P did, so a second sync that keeps the overlay's answer differs from T.
    expect(first.frameworks, `the first overlay's resolving frameworks against P's`).not.toEqual(run.parentFrameworks);
    expect(namedSiteRows(run, first.rows), "the named readers' answers in the first overlay against P")
      .not.toEqual(namedSiteRows(run, run.parent));
    const second = run.schema.slice(first.selections);
    const text = JSON.stringify({
      routes: run.routes, second: second.map(arm => ({ frameworks: arm.frameworks, producers: describeProducers(run, arm.result) })),
    });
    if (run.routes.at(-1)?.route !== 'keyed') throw new Error(`the second sync did not select over the first overlay: ${text}`);
    expect(second.map(arm => arm.frameworks?.before), `the second sync's predecessor framework sets: ${text}`).toContainEqual(first.frameworks);
    expect(run.published, `the second sync's graph against a fresh index of T: ${text}`).toEqual(run.fresh);
  }, 180_000);
});
