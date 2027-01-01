/**
 * Ruling 136 fixture matrix for scoped shared sync (INFRA-6812, Requirement 9).
 *
 * Every edit shape in `shared-scoped-sync-matrix-shapes.ts` runs from a clean
 * base and from an existing overlay, then through a first edit, a second edit,
 * a revert of the second edit and a revert of the first. This is a port of the
 * 02:47Z driver (`fixture-red.mjs`, matrix mode) into the repository.
 *
 * Each step has two tests, named `<shape> <predecessor> <step>: ...`:
 * - `parity with a fresh index`: after the step, the reopened publication and
 *   the four phase snapshots of the sync equal a fresh standalone index of the
 *   same tree (payload rows with multiplicity, the ordered reference stream,
 *   origins, the reader's search postings and vocabulary), the witnesses show
 *   the shape's expected graph, the base-relative difference count is right,
 *   and the CLI `node` read is byte-equal (first edit and second revert).
 * - `keyed incremental completion` (not for `before`): the sync ran exactly one
 *   replay with route `keyed` (a null route fails), the product did not force
 *   exact replay, no donor bytes were copied, and the replay did positive
 *   producer or graph work. A restore to the base needs no replay. An edit to an
 *   unindexed manifest parses nothing, resolves nothing, runs no EventEmitter
 *   evaluation and visits no raw references. A shape that damages its
 *   predecessor (`damage`) damages the first predecessor overlay that holds the
 *   damaged record; that step must report the shape's rebuild route and reason,
 *   and the steps after it are keyed as above.
 * Each failure message starts with its category: `route:`, `work:`,
 * `parity:`, `sync:`, `fixture:` (the fixture does not exercise its shape) or
 * `UNKNOWN:` (the check could not read what it checks).
 *
 * The overlay predecessor's setup sync changes `overlay_anchor.py` and writes
 * the shape's `overlay` files; the R9_MATRIX_STEP line of the first edit logs
 * that sync's replay receipts as `establish`.
 *
 * Two comparisons the 02:47Z run classified as diagnostics, not findings, are
 * logged as R9_MATRIX_DIAGNOSTIC lines and do not fail a test: the whole edge
 * sequence ordered by numeric row ID (ruling 136 section 6 replaced that
 * comparator), and the name vocabulary inside phase snapshots (the reader's
 * vocabulary in the reopened publication is asserted).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, vi } from 'vitest';
import { checkOrigins, compareRows, compareSearchIndexes } from '../scripts/shared-graph/rows.mjs';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import type { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import * as eventEmitter from '../src/resolution/event-emitter-synthesizer';
import { SHARED_HAS_DELTA_KEY } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { shapes, type MatrixShape, type PredecessorDamage, type Row, type WitnessDb } from './shared-scoped-sync-matrix-shapes';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1 and 2.5): each red cell of
// this matrix, the pull request that turns it green, and the failure it shows until
// then. `expectedRedTest` checks the reason on every run; the PR that turns a cell
// green deletes its entry. Each reason is the cell's only problem, so a cell that
// also shows another route, work or sync problem (a strict-mode refusal, a crash)
// fails. With the work counters read after `apply` and reference order compared by
// logical order, 2.5's 20 zero-work cells and 13 ordered-reference cells are green
// and have no entry.
const MANIFEST_EVALUATOR = /^unindexed-manifest-edit (clean|overlay) [a-z-]+ route and work: work: the unindexed manifest edit ran the EventEmitter evaluator \d+ time\(s\) sync=\{[^\n]*\}: expected \[ Array\(1\) \] to deeply equal \[\]/;
const EXPECTED_RED: ExpectedRedTable = {
  'unindexed-manifest-edit clean first: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit clean second: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit clean revert-second: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit overlay first: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit overlay second: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit overlay revert-second: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
  'unindexed-manifest-edit overlay revert-first: keyed incremental completion': { pr: 'c3', reason: MANIFEST_EVALUATOR },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const PHASES = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
const STEPS = ['before', 'first', 'second', 'revert-second', 'revert-first'] as const;
const VERSIONS = [0, 1, 2, 1, 0];
const STEP_TIMEOUT = 600_000;
// Repair plan 1.2 item 7: in CI (GitHub Actions) the CLI comparator runs on one
// predecessor x {first edit, second edit, revert} per shape; a managed Job, or
// any other run outside Actions, runs it on every step.
const CLI_COMPARE_IN_CI = { predecessor: 'overlay', steps: ['first', 'second', 'revert-first'] } as const;
function cliCompareRuns(predecessor: 'clean' | 'overlay', step: (typeof STEPS)[number]): boolean {
  return process.env.GITHUB_ACTIONS !== 'true'
    || (predecessor === CLI_COMPARE_IN_CI.predecessor && (CLI_COMPARE_IN_CI.steps as readonly string[]).includes(step));
}
// Files every matrix fixture holds besides its shape's own: the CLI anchor and
// the object whose members fill the search tables the snapshot checks read.
const FIXTURE_FILES: Record<string, string> = {
  '.gitignore': '.codegraph*/\n', 'fixture_anchor.py': 'def fixtureAnchor():\n    return 9\n',
  'fixture_object.ts': `export const fixtureObject = {\n${Array.from({ length: 12 }, (_, i) => `  fixtureMember${i}: ${i},`).join('\n')}\n};\n`,
  'overlay_anchor.py': 'def overlayBefore():\n    return 8\n',
};

type Environment = Record<string, string | undefined>;

interface DependencyExecution {
  route?: string;
  reason?: string;
  producerVisits?: number;
  exactAttempts?: number;
  donorBytes?: number;
}

interface ReplayRun {
  forcedByProduct: boolean;
  sparseFallback?: string;
  basePredecessor: boolean;
  existingOverlay: boolean;
  dependency?: DependencyExecution | null;
  sparsePublicationFallback?: unknown;
  transitive?: unknown;
  affected?: unknown;
  rawReferencesVisited?: number;
  exactResolved?: number;
  referenceWrites?: { inserted?: number; deleted?: number };
  /** The publication's per-table work counters and their written total. */
  tables?: Record<string, { read: number; copied: number; written: number }>;
  tablesWritten?: number;
  /** How the publication reached the overlay (`in-place` writes inside `apply`). */
  clone?: string;
  error?: string;
}

/**
 * The overlay database around one sync: `PRAGMA data_version` on one
 * connection held open across the step (reported only: every in-place step
 * commits `writePublication`), and a digest of its graph tables before and
 * after the step, which decides whether the step changed the overlay's graph.
 */
interface OverlayChange {
  dataVersion: { before: number | null; after: number | null };
  before: GraphDigest | null;
  after: GraphDigest | null;
  changed: boolean;
}

interface GraphDigest {
  digest: string;
  rows: Record<string, number>;
}

interface Sample {
  runs: ReplayRun[];
  attempts: number;
  derived: number;
  generation?: string;
  syncError?: string;
  parse: string[];
  phaseDirectory?: string;
  overlay?: OverlayChange | { unknown: string };
}

interface Fixture {
  directory: string;
  root: string;
  checkout: SharedCheckout;
  generation: string;
  environment: Environment;
  write(changes: Record<string, string | null>): void;
}

interface Oracle {
  phases?: string;
  oracle: string;
  cliEnv: Environment;
}

interface StepResult {
  /** `fixture:` problems, then `parity:` problems, of the state after this step. */
  parity: string[];
  /** `sync:`, `route:` and `work:` problems of this step's sync; empty for `before`. */
  incremental: string[];
  evidence: Record<string, unknown>;
}

let observation: Sample | undefined;
/** Each replay's publication; an in-place publication counts its writes later, inside `apply`. */
const publications = new WeakMap<ReplayRun, { clone: string; tables: ReplayRun['tables'] }>();

async function withEnv<T>(mapping: Environment, run: () => T | Promise<T>): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(mapping)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await run(); }
  finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeFiles(root: string, changes: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(changes)) {
    const destination = path.join(root, file);
    if (text === null) fs.rmSync(destination, { force: true });
    else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, text);
    }
  }
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 800);
}

/** The table a rows.mjs check failure names, if any. */
function failedTable(error: unknown): unknown {
  if (!error || typeof error !== 'object' || !('detail' in error)) return undefined;
  const detail = error.detail;
  return detail && typeof detail === 'object' && 'table' in detail ? detail.table : undefined;
}

beforeAll(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const originalReplay = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const sample = observation;
    if (!sample) return originalReplay(options);
    const entry: ReplayRun = {
      forcedByProduct: Boolean(options.forceExactReplay), sparseFallback: options.sparsePublicationFallback,
      basePredecessor: options.basePredecessor !== undefined, existingOverlay: Boolean(options.previousOverlayPath),
    };
    sample.runs.push(entry);
    try {
      const result = await originalReplay({ ...options, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & {
        dependencyExecution?: DependencyExecution; sparsePublicationFallback?: unknown; transitiveExecution?: unknown;
        affectedExecution?: unknown; rawReferencesVisited?: number;
      };
      entry.dependency = work.dependencyExecution ?? null;
      entry.sparsePublicationFallback = work.sparsePublicationFallback;
      entry.transitive = work.transitiveExecution;
      entry.affected = work.affectedExecution;
      entry.rawReferencesVisited = work.rawReferencesVisited;
      entry.exactResolved = result.referenceReuse?.resolved;
      entry.referenceWrites = { inserted: result.referenceWrites?.inserted, deleted: result.referenceWrites?.deleted };
      if (result.publication) publications.set(entry, result.publication.work);
      return result;
    } catch (error) {
      entry.error = message(error);
      throw error;
    }
  });
  const originalResolve = ReferenceResolver.prototype.resolveOne;
  vi.spyOn(ReferenceResolver.prototype, 'resolveOne').mockImplementation(function (this: ReferenceResolver, ...args) {
    if (observation) observation.attempts++;
    return originalResolve.apply(this, args);
  });
  const originalEmitter = eventEmitter.eventEmitterEdges;
  vi.spyOn(eventEmitter, 'eventEmitterEdges').mockImplementation(function (this: unknown, ...args) {
    if (observation) observation.derived++;
    return originalEmitter.apply(this, args);
  });
});

afterAll(() => { vi.restoreAllMocks(); });

function recordPublicationWork(entry: ReplayRun, work: { clone: string; tables: ReplayRun['tables'] } | undefined): void {
  entry.clone = work?.clone;
  entry.tables = structuredClone(work?.tables ?? {});
  entry.tablesWritten = Object.values(entry.tables).reduce((sum, table) => sum + (table.written ?? 0), 0);
}

// The overlay's graph rows: visible graph tables, masks and raw extraction.
const GRAPH_TABLES = `name IN ('files', 'nodes', 'edges', 'unresolved_refs', 'object_members')
  OR name LIKE 'mask\\_%' ESCAPE '\\' OR name LIKE 'raw\\_%' ESCAPE '\\'`;

function graphDigest(file: string): GraphDigest | null {
  if (!fs.existsSync(file)) return null;
  // Read-write, so a WAL overlay opens without its sidecars; nothing is written.
  const db = new DatabaseSync(file);
  try {
    const tables = db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND (${GRAPH_TABLES}) ORDER BY name`)
      .all().map(row => String(row.name));
    if (!tables.length) throw new Error(`UNKNOWN: ${file} has no graph table`);
    const hash = createHash('sha256');
    const rows: Record<string, number> = {};
    for (const table of tables) {
      const lines = db.prepare(`SELECT * FROM main."${table}"`).all().map(row => JSON.stringify(row)).sort();
      hash.update(`${table}\0${lines.length}\0`);
      for (const line of lines) hash.update(`${line}\n`);
      rows[table] = lines.length;
    }
    return { digest: hash.digest('hex'), rows };
  } finally { db.close(); }
}

function dataVersion(db: DatabaseSync | undefined): number | null {
  const value = db?.prepare('PRAGMA data_version').get()?.data_version;
  return typeof value === 'number' ? value : null;
}

async function createFixture(id: string, source: Record<string, string>): Promise<Fixture> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-r9-matrix-${id}-`));
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = `example.invalid/codegraph/${id}`;
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  fs.mkdirSync(store);
  const environment: Environment = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_TRACE_SHARED_PHASES: undefined, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: undefined };
  writeFiles(root, { ...FIXTURE_FILES, ...source });
  const runGit = (...args: string[]) => git(root, ['-c', 'core.hooksPath=/dev/null', ...args]).trim();
  runGit('init', '-q', '--initial-branch=main');
  runGit('remote', 'add', 'origin', `https://${repo}.git`);
  runGit('add', '--all');
  runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Public synthetic fixture');
  const commit = runGit('rev-parse', 'HEAD');
  runGit('update-ref', 'refs/remotes/origin/main', commit);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'),
    JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
  const { checkout, generation } = await withEnv(environment, async () => {
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('UNKNOWN: fixture did not bind to the shared store');
    const manifest = await buildBase(repo);
    if (manifest.commit !== commit) throw new Error(`UNKNOWN: base built ${manifest.commit}, expected ${commit}`);
    const initialized = await initShared(checkout);
    if (initialized !== manifest.generation) throw new Error(`UNKNOWN: init published ${initialized}, expected ${manifest.generation}`);
    // The generation directory must exist; a missing base is a setup failure, not a finding.
    fs.accessSync(path.join(generationDirectory(checkout.repoDir, manifest.generation), 'codegraph.db'));
    return { checkout, generation: manifest.generation };
  });
  return { directory, root, checkout, generation, environment, write: changes => writeFiles(root, changes) };
}

async function inputsOf(fixture: Fixture): Promise<Map<string, string>> {
  return new Map(await withEnv(fixture.environment, () => snapshot(fixture.root).inputs));
}

/**
 * Drops `damage.column` from the predecessor overlay's `damage.table`, as the
 * review controls' `damagePredecessorEdgeOrder` does. Returns false, and
 * changes nothing, when the overlay has no such column.
 */
async function damagePredecessor(fixture: Fixture, damage: PredecessorDamage): Promise<boolean> {
  const filename = await withEnv(fixture.environment, () => overlayPath(fixture.checkout));
  if (!fs.existsSync(filename)) return false;
  const reader = createDatabase(filename, { readOnly: true }).db;
  let columns: unknown[];
  try { columns = reader.prepare('SELECT name FROM pragma_table_info(?)').all(damage.table).map(row => row.name); }
  finally { reader.close(); }
  if (!columns.includes(damage.column)) return false;
  const mode = fs.statSync(filename).mode & 0o777;
  fs.chmodSync(filename, mode | 0o200);
  try {
    const { db } = createDatabase(filename);
    try { db.exec(`ALTER TABLE ${damage.table} DROP COLUMN ${damage.column}`); }
    finally { db.close(); }
    return true;
  } finally { fs.chmodSync(filename, mode); }
}

function reopen(fixture: Fixture, differences?: number): DatabaseConnection {
  const { connection, status } = openSharedIndex(fixture.checkout);
  if (!connection) throw new Error(`UNKNOWN: reopened reader has no connection: ${JSON.stringify(status)}`);
  try {
    expect(status.state, 'reopened state').toBe('ready');
    expect(status.generation, 'reopened generation').toBe(fixture.generation);
    if (differences !== undefined) expect(status.differences, 'reopened difference count').toBe(differences);
    return connection;
  } catch (error) { connection.close(); throw error; }
}

async function observeSync(fixture: Fixture, label: string, snapshots: boolean): Promise<Sample> {
  const parse = path.join(fixture.directory, `${label}.parse`);
  const phaseDirectory = snapshots ? path.join(fixture.directory, `shared-${label}`) : undefined;
  if (phaseDirectory) fs.mkdirSync(phaseDirectory, { recursive: true });
  const sample: Sample = { runs: [], attempts: 0, derived: 0, parse: [], phaseDirectory };
  const settings: Environment = { ...fixture.environment, CODEGRAPH_TRACE_REPLAY_WORK: '1', CODEGRAPH_TRACE_PARSE: parse,
    CODEGRAPH_SHARED_PHASE_SNAPSHOTS: phaseDirectory };
  const overlay = await withEnv(fixture.environment, () => overlayPath(fixture.checkout));
  let held: DatabaseSync | undefined;
  let before: GraphDigest | null = null;
  let versionBefore: number | null = null;
  try {
    before = graphDigest(overlay);
    held = fs.existsSync(overlay) ? new DatabaseSync(overlay) : undefined;
    versionBefore = dataVersion(held);
  } catch (error) {
    held?.close();
    held = undefined;
    sample.overlay = { unknown: `before: ${message(error)}` };
  }
  try {
    observation = sample;
    sample.generation = await withEnv(settings, () => syncShared(fixture.checkout));
  } catch (error) {
    const state = error && typeof error === 'object' && 'state' in error ? String(error.state) : 'unclassified';
    sample.syncError = `${state}: ${message(error)}`;
  } finally { observation = undefined; }
  // Read the work counters after the sync: `apply` (init.ts) has run by now.
  for (const run of sample.runs) recordPublicationWork(run, publications.get(run));
  if (!sample.overlay) {
    try {
      const versionAfter = dataVersion(held);
      held?.close();
      held = undefined;
      const after = graphDigest(overlay);
      sample.overlay = { dataVersion: { before: versionBefore, after: versionAfter }, before, after,
        changed: before?.digest !== after?.digest };
    } catch (error) {
      sample.overlay = { unknown: `after: ${message(error)}` };
    }
  }
  held?.close();
  sample.parse = fs.existsSync(parse) ? fs.readFileSync(parse, 'utf8').trim().split('\n').filter(Boolean) : [];
  return sample;
}

async function fresh(fixture: Fixture, label: string): Promise<Oracle> {
  const phases = path.join(fixture.directory, `fresh-${label}`);
  const dir = `.codegraph-fresh-${label}`;
  fs.mkdirSync(phases);
  const oracle = await withEnv({ ...fixture.environment, CODEGRAPH_DIR: dir, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: phases }, async () => {
    const graph = await CodeGraph.init(fixture.root);
    try {
      const index = await graph.indexAll();
      if (!(index.success && index.filesIndexed > 0 && index.filesErrored === 0)) {
        throw new Error(`UNKNOWN: fresh graph ${index.filesIndexed} indexed, ${index.filesErrored} errored`);
      }
      return getDatabasePath(fixture.root);
    } finally { graph.close(); }
  });
  return { phases, oracle, cliEnv: { ...fixture.environment, XDG_CONFIG_HOME: path.join(fixture.directory, 'empty-config'),
    CODEGRAPH_SHARED_DIR: path.join(fixture.directory, 'empty-store'), CODEGRAPH_DIR: dir } };
}

function inspect<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return run(db); } finally { db.close(); }
}

function payloadRow(row: Row): Row {
  const payload: Row = { ...row };
  for (const key of ['metadata', 'candidates']) {
    if (typeof payload[key] === 'string') payload[key] = JSON.parse(payload[key] as string);
  }
  return payload;
}

// The 02:47Z driver's stream in numeric ID order (storage order). Ruling 136
// item 6 replaced it as the oracle; the matrix only logs it for edges.
function storageRows(db: WitnessDb, namespace: string, table: string, fields: string): Row[] {
  return db.prepare(`SELECT ${fields} FROM ${namespace}.${table} ORDER BY abs(id), id DESC`).all().map(payloadRow);
}

// Logical order (ruling 136 item 6) with the keys of part a's rows check
// (`rows.mjs`, compareOrderedPayloads): the order view of a published overlay
// or the order table of a phase snapshot when the database has one, otherwise
// the native ID order of a fresh index; ties by ID descending. Every ordinal
// must be an integer above the one before it.
function logicalRows(db: WitnessDb, namespace: string, table: 'edges' | 'unresolved_refs', fields: string): Row[] {
  const view = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const ordered = db.prepare(`SELECT 1 AS present FROM ${namespace}.sqlite_schema WHERE name = ?`).get(view);
  const rows = db.prepare(`SELECT ${ordered ? 'o.ordinal' : 'abs(r.id)'} AS ordinal, ${fields} FROM ${namespace}.${table} r
    ${ordered ? `LEFT JOIN ${namespace}.${view} o ON o.id = r.id` : ''} ORDER BY ordinal, r.id DESC`).all();
  let previous = 0;
  return rows.map(({ ordinal, ...row }) => {
    if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal <= previous) {
      throw new Error(`invalid or repeated ${table} ordinal ${String(ordinal)} after ${previous} in ${namespace}`);
    }
    previous = ordinal;
    return payloadRow(row);
  });
}

function compareOrdered(wanted: WitnessDb, observed: WitnessDb, schema: string, table: string, fields: string,
  rows: (db: WitnessDb, namespace: string, fields: string) => Row[]): number {
  const expected = rows(wanted, 'main', fields);
  const actual = rows(observed, schema, fields);
  const first = expected.findIndex((value, i) => !isDeepStrictEqual(value, actual[i]));
  if (expected.length !== actual.length || first !== -1) {
    throw new Error(`Ordered payload streams differ: ${expected.length}/${actual.length} rows; first index ${first}, `
      + `fresh ${JSON.stringify(expected[first])}, shared ${JSON.stringify(actual[first])}`);
  }
  return actual.length;
}

function compareSearch(wanted: unknown, observed: WitnessDb, schema: 'main' | 'temp', label: string) {
  const baseOnlySearch = schema === 'temp'
    && !observed.prepare('SELECT 1 FROM main.project_metadata WHERE key=?').get(SHARED_HAS_DELTA_KEY);
  return compareSearchIndexes(wanted, observed, schema, label,
    { baseOnlySearch, requireSearchPopulation: schema === 'temp' ? 'verify-empty' : true });
}

class StepChecks {
  readonly fixture: string[] = [];
  readonly parity: string[] = [];
  readonly diagnostics: string[] = [];

  constructor(private readonly name: string) {}

  /** Runs one check; a failure is recorded under its category and returned as false. */
  record(category: 'fixture' | 'parity', label: string, run: () => unknown): boolean {
    try {
      run();
      return true;
    } catch (error) {
      const text = message(error);
      (category === 'fixture' ? this.fixture : this.parity)
        .push(`${text.includes('UNKNOWN') ? 'UNKNOWN' : category}: ${label}: ${text}`);
      return false;
    }
  }

  diagnostic(label: string, run: () => unknown, isDiagnostic: (error: unknown) => boolean = () => true): void {
    try { run(); } catch (error) {
      if (!isDiagnostic(error)) {
        this.parity.push(`parity: ${label}: ${message(error)}`);
        return;
      }
      this.diagnostics.push(label);
      console.log(`R9_MATRIX_DIAGNOSTIC ${JSON.stringify({ test: this.name, check: label, reason: message(error) })}`);
    }
  }

  oracle(event: string, wanted: DatabaseSync, observed: WitnessDb, schema: 'main' | 'temp'): void {
    for (const table of ['files', 'nodes', 'edges', 'unresolved_refs']) {
      this.record('parity', `${event} payload/${table}`,
        () => compareRows(wanted, observed, schema, event, { only: [table], zero: ['unresolved_refs'] }));
    }
    this.record('parity', `${event} ordered-payload/unresolved_refs`, () => compareOrdered(wanted, observed, schema, 'unresolved_refs',
      'r.file_path,r.from_node_id,r.reference_name,r.reference_kind,r.language,r.line,r.col,r.status,json(r.candidates) AS candidates',
      (db, namespace, fields) => logicalRows(db, namespace, 'unresolved_refs', fields)));
    this.diagnostic(`${event} ordered-payload/edges (numeric ID order)`, () => compareOrdered(wanted, observed, schema, 'edges',
      'source,target,kind,line,col,provenance,json(metadata) AS metadata',
      (db, namespace, fields) => storageRows(db, namespace, 'edges', fields)));
    if (schema === 'temp') {
      this.record('parity', `${event} search-and-object-members`, () => compareSearch(wanted, observed, schema, event));
    } else {
      // Inside a phase snapshot only the vocabulary table is a diagnostic; search postings and members are asserted.
      this.diagnostic(`${event} search-and-object-members (snapshot vocabulary)`, () => compareSearch(wanted, observed, schema, event),
        error => failedTable(error) === 'name_segment_vocab');
    }
    this.record('parity', `${event} origins`, () => checkOrigins(observed, schema, event));
  }
}

function differences(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file)).sort();
}

function cliRead(fixture: Fixture, oracle: Oracle): void {
  const read = (overrides: Environment) => execFileSync(process.execPath, [BIN, 'node', 'fixtureAnchor', '--path', fixture.root], {
    cwd: fixture.root, env: { ...process.env, ...overrides, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' },
    timeout: 60_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
  const expected = read(oracle.cliEnv), actual = read(fixture.environment);
  if (!expected.includes('fixtureAnchor') || !actual.includes('fixtureAnchor')) throw new Error('UNKNOWN: CLI output missed fixtureAnchor');
  if (actual !== expected) throw new Error(`CLI node output differs from a fresh index: fresh ${JSON.stringify(expected)}, shared ${JSON.stringify(actual)}`);
}

/**
 * Repair plan 1.2 item 3: every matrix step runs the CLI comparator
 * (`scripts/shared-graph/cli-compare.mjs`) on the fixture's reads, the shared
 * checkout against the step's fresh index (in CI, only the steps
 * `cliCompareRuns` names). Stdout, stderr and the exit status must be
 * byte-equal; the multiset label and the cost go to the log.
 */
function cliReadsOf(oracle: Oracle, support: string[]): Array<{ args: string[] }> {
  const names = inspect(oracle.oracle, db => db.prepare(`SELECT DISTINCT name FROM nodes
    WHERE kind IN ('function', 'method', 'class', 'interface') AND file_path IN (SELECT value FROM json_each(?))
    ORDER BY name LIMIT 4`).all(JSON.stringify(support)).map(row => String((row as { name: unknown }).name)));
  const query = ['fixtureAnchor', ...names];
  return [
    ['node', 'fixtureAnchor'],
    ['query', 'fixtureAnchor', '--json'],
    ['context', query.join(' '), '--format', 'json', '--no-code'],
    ['explore', ...query],
    ['files', '--json'],
    ['cycles', '--json'],
  ].map(args => cliCompare.readSpec(args));
}

function cliCompareStep(name: string, fixture: Fixture, oracle: Oracle, support: string[], checks: StepChecks,
  evidence: Record<string, unknown>): void {
  const reads = cliReadsOf(oracle, support);
  const command = [process.execPath, BIN];
  const env = (overrides: Environment) => ({ ...process.env, ...overrides, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' });
  const started = Date.now();
  const shared = cliCompare.runReads({ command, cwd: fixture.root, env: env(fixture.environment), reads, timeout: 120_000 });
  const sharedMs = Date.now() - started;
  const fresh = cliCompare.runReads({ command, cwd: fixture.root, env: env(oracle.cliEnv), reads, timeout: 120_000 });
  const freshMs = Date.now() - started - sharedMs;
  const comparison = cliCompare.compareReads(shared, fresh, reads);
  const compareMs = Date.now() - started - sharedMs - freshMs;
  const cost = { reads: reads.length, sharedMs, freshMs, compareMs, totalMs: Date.now() - started };
  evidence.cliCompare = { state: comparison.state, labels: comparison.labels, cost };
  console.log(`R9_CLI_COMPARE ${JSON.stringify({ test: name, state: comparison.state, labels: comparison.labels, cost,
    reads: reads.map(spec => spec.args.join(' ')),
    failingFresh: comparison.failingFresh, failingShared: comparison.failingShared,
    differences: comparison.differences.map((d: { args: string[]; fields: string[]; label: string }) =>
      ({ read: d.args.join(' '), fields: d.fields, label: d.label })) })}`);
  checks.record('parity', 'CLI reads (cli-compare)', () => {
    if (comparison.state === 'differ') {
      throw new Error(`CLI reads differ from a fresh index: ${cliCompare.describeDifferences(comparison)}`);
    }
    if (!cliCompare.readsUseful(comparison, reads)) {
      throw new Error(`UNKNOWN: the fresh CLI reads do not all answer (${comparison.reason ?? JSON.stringify(comparison.failingFresh)})`);
    }
  });
}

/**
 * The route and work assertions of the 02:47Z driver's `incremental-completion`
 * check. `damaged` is the shape's damage when this step's predecessor carries it.
 */
/** A step's keyed incremental completion: UNKNOWN unless the fixture exercised its shape, else `incremental`. */
function completion(fixtureProblems: readonly string[], sample: Sample, fixture: Fixture, shape: MatrixShape,
  cleared: boolean, damaged?: PredecessorDamage): string[] {
  return fixtureProblems.length
    ? [`UNKNOWN: the fixture did not exercise its shape: ${fixtureProblems.join('; ')}`]
    : incremental(sample, fixture, shape, cleared, damaged);
}

function incremental(sample: Sample, fixture: Fixture, shape: MatrixShape, cleared: boolean, damaged?: PredecessorDamage): string[] {
  if (sample.syncError) return [`sync: the sync threw ${sample.syncError}`];
  const problems: string[] = [];
  if (sample.generation !== fixture.generation) {
    problems.push(`sync: published generation ${sample.generation}, expected ${fixture.generation}`);
  }
  if (cleared) {
    if (sample.runs.length) problems.push(`route: a full restore to the base ran ${sample.runs.length} replay(s); it needs none`);
    return problems;
  }
  if (damaged) {
    const dependency = sample.runs.at(-1)?.dependency;
    if (dependency?.route !== damaged.route || !damaged.reason.test(dependency.reason ?? '')) {
      problems.push(`route: the damaged predecessor took ${dependency?.route ?? 'null'} (${dependency?.reason ?? 'no reason'}), `
        + `expected ${damaged.route} with a reason matching ${damaged.reason}; runs ${JSON.stringify(sample.runs)}`);
    }
    return problems;
  }
  if (shape.noGraphInput) {
    if (sample.parse.length) problems.push(`work: the unindexed manifest edit parsed ${sample.parse.length} source file(s)`);
    if (sample.attempts) problems.push(`work: the unindexed manifest edit attempted ${sample.attempts} ordinary resolution(s)`);
    if (sample.derived) problems.push(`work: the unindexed manifest edit ran the EventEmitter evaluator ${sample.derived} time(s)`);
    for (const run of sample.runs) {
      if (run.forcedByProduct) problems.push('route: the unindexed manifest edit forced exact replay');
      if (run.rawReferencesVisited) problems.push(`work: the unindexed manifest edit visited ${run.rawReferencesVisited} raw reference(s)`);
    }
    return problems;
  }
  if (!sample.runs.length) return [...problems, 'route: no replay receipt for a graph-changing edit'];
  if (sample.runs.length !== 1) {
    problems.push(`route: ${sample.runs.length} replay attempts: ${JSON.stringify(sample.runs.map(run => run.error ?? run.sparseFallback ?? null))}`);
  }
  const run = sample.runs.at(-1)!;
  const dependency = run.dependency;
  const context = JSON.stringify({ sparse: run.sparsePublicationFallback ?? run.sparseFallback ?? null,
    transitive: run.transitive ?? null, affected: run.affected ?? null, raw: run.rawReferencesVisited ?? null,
    exact: run.exactResolved ?? null, error: run.error ?? null });
  if (!dependency) return [...problems, `route: null (no dependencyExecution receipt) ${context}`];
  if (dependency.route !== 'keyed') {
    return [...problems, `route: ${dependency.route} (${dependency.reason ?? 'no reason'}) ${JSON.stringify(dependency)} ${context}`];
  }
  if (run.forcedByProduct) problems.push('route: the product forced exact replay');
  if (dependency.donorBytes !== 0) problems.push(`work: donor copy of ${dependency.donorBytes} byte(s)`);
  const writes = (run.referenceWrites?.inserted ?? 0) + (run.referenceWrites?.deleted ?? 0);
  if (!((dependency.producerVisits ?? 0) > 0 || writes > 0 || (run.tablesWritten ?? 0) > 0)) {
    // The overlay's graph digest, not the counters, decides whether the step did graph work.
    const overlay = sample.overlay;
    if (!overlay || 'unknown' in overlay) {
      problems.push(`UNKNOWN: work: zero work counted and the overlay digest is unreadable (${overlay?.unknown ?? 'not read'}) ${JSON.stringify(dependency)}`);
    } else if (overlay.changed) {
      problems.push(`work: counter defect: the overlay's graph tables changed while the work counters read 0 ${JSON.stringify(dependency)} `
        + `${JSON.stringify({ clone: run.clone, rows: [overlay.before?.rows ?? null, overlay.after?.rows ?? null] })}`);
    } else {
      problems.push(`work: S-i: no positive graph or producer work, and the overlay's graph tables did not change ${JSON.stringify(dependency)}`);
    }
  }
  return problems;
}

class MatrixRun {
  private readonly results: Promise<StepResult>[] = [];
  private fixture?: Fixture;
  private setupError?: string;
  private baseInputs = new Map<string, string>();
  private previousInputs = new Map<string, string>();
  private unchangedBytes: [string, string][] = [];
  private winnerPair?: unknown[];
  /** The replay receipts of the overlay predecessor's setup sync. */
  private establishRuns?: ReplayRun[];
  /** The step before whose sync the shape's predecessor damage was made. */
  private damagedAt?: number;
  private readonly id: string;
  private readonly support: string[];
  private readonly changes: (Record<string, string | null> | null)[];

  constructor(private readonly shape: MatrixShape, private readonly predecessor: 'clean' | 'overlay') {
    this.id = `${shape.id}-${predecessor}`;
    this.support = [...new Set(shape.edits.flatMap(edit => Object.keys(edit)))];
    const first = { ...shape.initial, ...shape.edits[0] };
    const restore = (source: Record<string, string | null>) =>
      Object.fromEntries(this.support.map(file => [file, source[file] ?? null]));
    this.changes = [null, shape.edits[0]!, shape.edits[1]!, restore(first), restore(shape.initial)];
  }

  /** Steps run strictly in order, once each, even when an earlier test timed out. */
  step(index: number): Promise<StepResult> {
    if (!this.results[index]) {
      const previous = index === 0 ? this.setup() : this.step(index - 1).then(() => undefined);
      this.results[index] = previous.then(() => this.run(index));
    }
    return this.results[index]!;
  }

  dispose(): void {
    if (this.fixture) fs.rmSync(this.fixture.directory, { recursive: true, force: true });
  }

  private async setup(): Promise<void> {
    try {
      const fixture = await createFixture(this.id, this.shape.initial);
      this.fixture = fixture;
      this.baseInputs = this.previousInputs = await inputsOf(fixture);
      if (this.predecessor === 'overlay') {
        const overlay = this.shape.overlay ?? {};
        fixture.write({ 'overlay_anchor.py': 'def overlayAfter():\n    return 8\n', ...overlay });
        const established = await observeSync(fixture, `${this.id}-establish`, false);
        this.establishRuns = established.runs;
        if (established.generation !== fixture.generation) {
          throw new Error(`UNKNOWN: the overlay setup sync did not publish (${established.syncError ?? established.generation})`);
        }
        await withEnv(fixture.environment, () => {
          const opened = reopen(fixture, 1 + Object.keys(overlay).length);
          try {
            if (!opened.getDb().prepare("SELECT 1 FROM nodes WHERE name='overlayAfter'").get()) {
              throw new Error('UNKNOWN: overlay setup marker absent');
            }
          } finally { opened.close(); }
        });
        this.previousInputs = await inputsOf(fixture);
      }
      this.unchangedBytes = (this.shape.unchanged ?? []).map(file => [file, fs.readFileSync(path.join(fixture.root, file), 'utf8')]);
    } catch (error) {
      this.setupError = message(error);
    }
  }

  private async run(index: number): Promise<StepResult> {
    const name = `${this.shape.id} ${this.predecessor} ${STEPS[index]}`;
    const fixture = this.fixture;
    if (this.setupError !== undefined || !fixture) {
      const problem = `UNKNOWN: setup failed: ${this.setupError ?? 'no fixture'}`;
      return { parity: [problem], incremental: [problem], evidence: {} };
    }
    const checks = new StepChecks(name);
    const evidence: Record<string, unknown> = { test: name };
    let incrementalProblems: string[] = [];
    try {
      const { shape } = this;
      const version = VERSIONS[index]!;
      const change = this.changes[index];
      if (change) fixture.write(change);
      const inputs = await inputsOf(fixture);
      const currentDifferences = differences(this.baseInputs, inputs);
      const deltaPaths = differences(this.previousInputs, inputs);
      this.previousInputs = inputs;
      evidence.deltaPaths = deltaPaths;
      evidence.currentDifferences = currentDifferences;
      checks.record('fixture', 'source-delta', () => {
        if (index > 0 && !(deltaPaths.length > 0 && deltaPaths.every(file => this.support.includes(file)))) {
          throw new Error(`unexpected source delta ${JSON.stringify(deltaPaths)}`);
        }
        for (const [file, bytes] of this.unchangedBytes) {
          if (fs.readFileSync(path.join(fixture.root, file), 'utf8') !== bytes) throw new Error(`${file} changed`);
        }
      });
      const label = `${this.id}-${STEPS[index]}`;
      const oracle = await fresh(fixture, label);
      checks.record('fixture', 'fresh/raw-witness', () => inspect(path.join(oracle.phases!, PHASES[0]!),
        db => expect(shape.raw(db), 'fresh raw witness').toEqual(shape.rawExpected[version])));
      checks.record('fixture', 'fresh/graph-witness', () => inspect(oracle.oracle, db => {
        expect(shape.graph(db), 'fresh graph witness').toEqual(shape.graphExpected[version]);
        if (shape.winner) {
          const [edge] = shape.winner(db);
          if (!edge?.source || !edge.target) throw new Error('the fresh graph has no winning synthesized edge');
          const pair = [edge.source, edge.target];
          if (!this.winnerPair) this.winnerPair = pair;
          else expect(pair, 'winning edge endpoints stay fixed').toEqual(this.winnerPair);
        }
      }));
      const cleared = index > 0 && currentDifferences.length === 0;
      if (index === 1 && this.establishRuns) evidence.establish = this.establishRuns;
      const { damage } = shape;
      if (damage && index > 0 && !cleared && this.damagedAt === undefined && await damagePredecessor(fixture, damage)) {
        this.damagedAt = index;
      }
      evidence.damagedAt = this.damagedAt;
      const measured = index > 0 ? await observeSync(fixture, label, !cleared) : undefined;

      await withEnv(fixture.environment, () => {
        let graph: DatabaseConnection;
        try { graph = reopen(fixture); }
        catch (error) { checks.parity.push(`UNKNOWN: reopened: ${message(error)}`); return; }
        try {
          const db = graph.getDb();
          checks.record('parity', 'reopened/base-relative-difference-count', () => {
            const status = openSharedIndex(fixture.checkout);
            try {
              if (!status.connection) throw new Error('UNKNOWN: second open failed');
              const indexed = currentDifferences.filter(file => !shape.noGraphInput || !this.support.includes(file)).length;
              expect(status.status.differences, 'base-relative difference count').toBe(indexed);
            } finally { status.connection?.close(); }
          });
          checks.record('parity', 'reopened/graph-witness', () =>
            expect(shape.graph(db), 'reopened graph witness').toEqual(shape.graphExpected[version]));
          inspect(oracle.oracle, wanted => checks.oracle('reopened', wanted, db, 'temp'));
        } finally { graph.close(); }
      });
      if (index === 1 || index === 3) checks.record('parity', 'CLI node bytes', () => cliRead(fixture, oracle));
      if (cliCompareRuns(this.predecessor, STEPS[index]!)) {
        try { cliCompareStep(name, fixture, oracle, this.support, checks, evidence); }
        catch (error) { checks.parity.push(`UNKNOWN: CLI reads (cli-compare) did not run: ${message(error)}`); }
      } else evidence.cliCompare = { state: 'not run: CI subset (repair plan 1.2 item 7)' };

      if (measured) {
        evidence.sync = { generation: measured.generation, syncError: measured.syncError, attempts: measured.attempts,
          derived: measured.derived, parsed: measured.parse.length, runs: measured.runs };
        evidence.overlay = measured.overlay && ('unknown' in measured.overlay ? measured.overlay : {
          dataVersion: measured.overlay.dataVersion, changed: measured.overlay.changed,
          digest: [measured.overlay.before?.digest ?? null, measured.overlay.after?.digest ?? null],
          rows: [measured.overlay.before?.rows ?? null, measured.overlay.after?.rows ?? null] });
        if (!cleared && !(shape.noGraphInput && !measured.runs.length)) {
          for (const phase of PHASES) {
            const wanted = path.join(oracle.phases!, phase);
            const observed = measured.phaseDirectory && path.join(measured.phaseDirectory, phase);
            if (!fs.existsSync(wanted) || !observed || !fs.existsSync(observed)) {
              checks.parity.push(`UNKNOWN: ${phase} checkpoint missing (fresh=${fs.existsSync(wanted)}, shared=${Boolean(observed && fs.existsSync(observed))})`);
              continue;
            }
            inspect(wanted, a => inspect(observed, b => {
              if (phase === PHASES[0]) {
                checks.record('parity', 'shared/raw-witness', () =>
                  expect(shape.raw(b), 'shared raw witness').toEqual(shape.rawExpected[version]));
              }
              checks.oracle(phase, a, b, 'main');
            }));
          }
        }
        incrementalProblems = completion(checks.fixture, measured, fixture, shape, cleared,
          this.damagedAt === index ? shape.damage : undefined);
        if (shape.damage && index >= 2 && this.damagedAt === undefined) {
          incrementalProblems.push(`UNKNOWN: no predecessor overlay held ${shape.damage.table}.${shape.damage.column} to damage by step ${STEPS[index]}`);
        }
      }
    } catch (error) {
      const problem = `UNKNOWN: step failed: ${message(error)}`;
      checks.parity.push(problem);
      if (index > 0) incrementalProblems = [problem];
    }
    evidence.diagnostics = checks.diagnostics;
    const result = { parity: [...checks.fixture, ...checks.parity], incremental: incrementalProblems, evidence };
    console.log(`R9_MATRIX_STEP ${JSON.stringify({ ...evidence, parity: result.parity, incremental: result.incremental })}`);
    return result;
  }
}

for (const shape of shapes) {
  for (const predecessor of ['clean', 'overlay'] as const) {
    describe.runIf(process.platform === 'linux')(`${shape.id} from a ${predecessor} predecessor`, () => {
      const run = new MatrixRun(shape, predecessor);
      afterAll(() => run.dispose());
      STEPS.forEach((step, index) => {
        const name = `${shape.id} ${predecessor} ${step}`;
        test(`${name}: parity with a fresh index`, async () => {
          const result = await run.step(index);
          // The problems go in the message: vitest prints a long array as `[ Array(n) ]`.
          expect(result.parity, `${name} parity: ${result.parity.join(' | ')}`).toEqual([]);
        }, STEP_TIMEOUT);
        if (index === 0) return;
        test(`${name}: keyed incremental completion`, async () => {
          const result = await run.step(index);
          expect(result.incremental, `${name} route and work: ${result.incremental.join(' | ')} `
            + `sync=${JSON.stringify(result.evidence.sync ?? null)}`).toEqual([]);
        }, STEP_TIMEOUT);
        // Counter control: this in-place step deletes and inserts the nodes of
        // definitions.py, so a counter read that misses `apply` reads 0 here.
        if (shape.id === 'definition-removal' && step === 'second') {
          test(`${name}: counter control, nodes written > 0`, async () => {
            const result = await run.step(index);
            const runs = (result.evidence.sync as { runs?: ReplayRun[] } | undefined)?.runs ?? [];
            if (runs.length !== 1) throw new Error(`UNKNOWN: ${runs.length} replay receipts: ${JSON.stringify(result.evidence.sync ?? null)}`);
            const [only] = runs;
            expect(only!.tables?.nodes?.written ?? 0, `nodes written ${JSON.stringify({ clone: only!.clone, tables: only!.tables })}`)
              .toBeGreaterThan(0);
          }, STEP_TIMEOUT);
        }
      });
    });
  }
}

/**
 * Order controls (ruling 136 item 6; repair plan section 1, "Order"). On the raw
 * snapshot of a fresh index of `prerequisite-batch-boundary` after its first
 * edit (5,001 prerequisite references, so a second batch exists), a planted
 * copy goes through the checks the matrix runs on a shared raw snapshot: the
 * shape's raw witness and `StepChecks.oracle`. The ordered-reference check and
 * the batch witness must pass when only storage IDs differ, and must fail when a
 * reference moves, including the boundary reference moved into the next batch.
 */
describe.runIf(process.platform === 'linux')('prerequisite-batch-boundary logical-order controls', () => {
  const shape = shapes.find(candidate => candidate.id === 'prerequisite-batch-boundary')!;
  let directory = '';
  let raw = '';

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-r9-order-control-'));
    const root = path.join(directory, 'checkout');
    const phases = path.join(directory, 'phases');
    fs.mkdirSync(phases);
    // The matrix fixture's own files too, so the snapshot's search checks see the populations they see in the matrix.
    writeFiles(root, { ...FIXTURE_FILES, ...shape.initial, ...shape.edits[0] });
    await withEnv({ XDG_CONFIG_HOME: path.join(directory, 'config'), CODEGRAPH_SHARED_DIR: path.join(directory, 'store'),
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_PHASE_SNAPSHOTS: phases, CODEGRAPH_TRACE_SHARED_PHASES: undefined }, async () => {
      const graph = await CodeGraph.init(root);
      try {
        const index = await graph.indexAll();
        if (!(index.success && index.filesIndexed > 0 && index.filesErrored === 0)) {
          throw new Error(`UNKNOWN: fresh graph ${index.filesIndexed} indexed, ${index.filesErrored} errored`);
        }
      } finally { graph.close(); }
    });
    raw = path.join(phases, PHASES[0]!);
  }, STEP_TIMEOUT);

  afterAll(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); });

  function planted(label: string, plant: (db: DatabaseSync) => void): { parity: string[]; witness: unknown } {
    const fresh = inspect(raw, db => shape.raw(db));
    if (!isDeepStrictEqual(fresh, shape.rawExpected[1])) {
      throw new Error(`UNKNOWN: the fresh raw witness is ${JSON.stringify(fresh)}, not the shape's first-edit value`);
    }
    const copy = path.join(directory, `${label}.db`);
    fs.copyFileSync(raw, copy);
    const db = new DatabaseSync(copy);
    try { plant(db); } finally { db.close(); }
    const checks = new StepChecks(`order control ${label}`);
    let witness: unknown;
    inspect(raw, wanted => inspect(copy, observed => {
      witness = shape.raw(observed);
      checks.record('parity', 'shared/raw-witness', () => expect(witness, 'shared raw witness').toEqual(shape.rawExpected[1]));
      checks.oracle(PHASES[0]!, wanted, observed, 'main');
    }));
    return { parity: [...checks.fixture, ...checks.parity], witness };
  }

  /** Logical order equal to the fresh native order, with `id` moved to the end. */
  function identityOrderMoving(db: DatabaseSync, id: number | undefined): void {
    if (id === undefined) throw new Error('UNKNOWN: no reference to move');
    db.exec('CREATE TABLE logical_reference_order AS SELECT id, id AS ordinal FROM unresolved_refs');
    const moved = db.prepare('UPDATE logical_reference_order SET ordinal = (SELECT max(id) FROM unresolved_refs) + 1 WHERE id = ?').run(id);
    if (moved.changes !== 1) throw new Error(`UNKNOWN: moved ${moved.changes} references`);
  }

  test('order control: storage IDs alone differ, the matrix order checks pass', () => {
    const { parity } = planted('ids-only', db => {
      const { top } = db.prepare('SELECT max(abs(id)) AS top FROM unresolved_refs').get() as { top: number };
      if (!(top > 0 && top < 500_000)) throw new Error(`UNKNOWN: reference IDs up to ${top}`);
      // Reverse the storage order; the logical order keeps the fresh order.
      db.exec('UPDATE unresolved_refs SET id = 1000000 - id');
      db.exec('CREATE TABLE logical_reference_order AS SELECT id, 1000000 - id AS ordinal FROM unresolved_refs');
    });
    expect(parity, parity.join(' | ')).toEqual([]);
  }, STEP_TIMEOUT);

  test('order control: a moved reference fails the ordered-reference check', () => {
    const { parity } = planted('moved-reference', db =>
      identityOrderMoving(db, (db.prepare('SELECT min(id) AS id FROM unresolved_refs').get() as { id?: number } | undefined)?.id));
    expect(parity.some(problem => problem.startsWith(`parity: ${PHASES[0]} ordered-payload/unresolved_refs:`)), parity.join(' | ')).toBe(true);
  }, STEP_TIMEOUT);

  test('order control: the boundary reference planted in the next batch turns prerequisite-batch-boundary red', () => {
    const { parity, witness } = planted('boundary-next-batch', db => identityOrderMoving(db, (db.prepare(`SELECT id FROM unresolved_refs
      WHERE file_path = 'application/controllers/Boundary.php' AND reference_kind = 'extends' AND reference_name = 'VisibilityParent'`)
      .get() as { id?: number } | undefined)?.id));
    // The include moves up into batch 0 and the boundary reference follows it into batch 1.
    expect(witness, 'planted raw witness').toEqual([{ ref: 'imports', rank: 5000, batch: 0 }, { ref: 'extends', rank: 5001, batch: 1 }]);
    expect(parity.some(problem => problem.startsWith('parity: shared/raw-witness:')), parity.join(' | ')).toBe(true);
    expect(parity.some(problem => problem.startsWith(`parity: ${PHASES[0]} ordered-payload/unresolved_refs:`)), parity.join(' | ')).toBe(true);
  }, STEP_TIMEOUT);
});

/**
 * Planted samples for the keyed incremental completion cell (inventory #33). The cell ports the assertions of the
 * 02:47Z driver's `incremental` (`fixture-red.mjs:382-413`): sync error (383), the fixture's witnesses (387),
 * generation (392), a restore runs no replay (393), the unindexed manifest edit's parse, attempts, evaluator, forced
 * and raw-visit checks (395-399), a replay receipt (402), one replay (405), route keyed (406), not forced and no donor
 * bytes (410), positive work (413); and this matrix's own damaged-predecessor route and zero-work UNKNOWN and counter
 * defect. Most never failed in a matrix run, so each gets a sample that breaks it alone: the cell must report exactly
 * one problem, of its category and carrying the planted value, while each clean sample reports none.
 */
describe('keyed incremental completion: planted samples', () => {
  const fixture = { generation: 'generation-planted' } as Fixture;
  const keyedShape = shapes.find(candidate => candidate.id === 'reference-insertion')!;
  const manifestShape = shapes.find(candidate => candidate.noGraphInput)!;
  const damage: PredecessorDamage = { table: 'planted_table', column: 'planted_column', route: 'fallback', reason: /^planted-damage$/ };
  const keyedRun = (): ReplayRun => ({ forcedByProduct: false, basePredecessor: false, existingOverlay: true,
    dependency: { route: 'keyed', producerVisits: 2, exactAttempts: 1, donorBytes: 0 }, rawReferencesVisited: 3,
    referenceWrites: { inserted: 1, deleted: 1 }, tablesWritten: 4 });
  const idleRun = (): ReplayRun => ({ ...keyedRun(), dependency: { route: 'keyed', producerVisits: 0, exactAttempts: 0, donorBytes: 0 },
    referenceWrites: { inserted: 0, deleted: 0 }, tablesWritten: 0 });
  const digest = (rows: number): GraphDigest => ({ digest: `digest-${rows}`, rows: { nodes: rows } });
  const keyedSample = (): Sample => ({ runs: [keyedRun()], attempts: 1, derived: 0, generation: fixture.generation, parse: ['calls.py'] });

  interface Planted {
    sample: () => Sample;
    shape?: MatrixShape;
    cleared?: boolean;
    damaged?: PredecessorDamage;
    fixtureProblems?: string[];
  }
  const cell = ({ sample, shape = keyedShape, cleared = false, damaged, fixtureProblems = [] }: Planted) =>
    completion(fixtureProblems, sample(), fixture, shape, cleared, damaged);

  const CLEAN: Record<string, Planted> = {
    'keyed edit': { sample: keyedSample },
    'counted work, unchanged digest': {
      sample: () => ({ ...keyedSample(), overlay: { dataVersion: { before: 1, after: 2 }, before: digest(1), after: digest(1), changed: false } }),
    },
    'restore to the base': { sample: () => ({ ...keyedSample(), runs: [], parse: [], attempts: 0 }), cleared: true },
    'unindexed manifest edit': { sample: () => ({ ...keyedSample(), runs: [], parse: [], attempts: 0 }), shape: manifestShape },
    'damaged predecessor rebuild': {
      sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), dependency: { route: 'fallback', reason: 'planted-damage' } }] }),
      damaged: damage,
    },
  };
  // Each plant breaks one assertion; `problem` names its category and the planted value it must carry.
  const PLANTED: Record<string, Planted & { problem: RegExp }> = {
    'sync error': { sample: () => ({ ...keyedSample(), syncError: 'planted-sync-error' }), problem: /^sync: .*planted-sync-error/ },
    'fixture witnesses': { sample: keyedSample, fixtureProblems: ['fixture: planted-witness'], problem: /^UNKNOWN: the fixture .*planted-witness/ },
    'published generation': { sample: () => ({ ...keyedSample(), generation: 'generation-other' }), problem: /^sync: .*generation-other/ },
    'full restore replayed': { sample: () => ({ ...keyedSample(), runs: [keyedRun(), keyedRun()] }), cleared: true, problem: /^route: .*restore.* 2 / },
    'damaged route': { sample: keyedSample, damaged: damage, problem: /^route: the damaged predecessor took keyed/ },
    'manifest parse': {
      sample: () => ({ ...keyedSample(), runs: [], attempts: 0, parse: ['a.py', 'b.py', 'c.py'] }), shape: manifestShape,
      problem: /^work: .*parsed 3 /,
    },
    'manifest attempts': {
      sample: () => ({ ...keyedSample(), runs: [], parse: [], attempts: 7 }), shape: manifestShape, problem: /^work: .*attempted 7 /,
    },
    'manifest evaluator': {
      sample: () => ({ ...keyedSample(), runs: [], parse: [], attempts: 0, derived: 5 }), shape: manifestShape,
      problem: /^work: .*evaluator 5 /,
    },
    'manifest forced': {
      sample: () => ({ ...keyedSample(), parse: [], attempts: 0, runs: [{ ...keyedRun(), forcedByProduct: true, rawReferencesVisited: 0 }] }),
      shape: manifestShape, problem: /^route: .*forced exact replay/,
    },
    'manifest raw visit': {
      sample: () => ({ ...keyedSample(), parse: [], attempts: 0, runs: [{ ...keyedRun(), rawReferencesVisited: 11 }] }),
      shape: manifestShape, problem: /^work: .*visited 11 raw/,
    },
    'no replay receipt': { sample: () => ({ ...keyedSample(), runs: [] }), problem: /^route: no replay receipt/ },
    'two replays': {
      sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), error: 'planted-first-replay' }, keyedRun()] }),
      problem: /^route: 2 replay attempts: .*planted-first-replay/,
    },
    'null route': { sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), dependency: null }] }), problem: /^route: null/ },
    'fallback route': {
      sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), dependency: { route: 'fallback', reason: 'planted-exit' } }] }),
      problem: /^route: fallback \(planted-exit\)/,
    },
    'forced exact replay': { sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), forcedByProduct: true }] }), problem: /^route: .*forced exact replay/ },
    'donor copy': {
      sample: () => ({ ...keyedSample(), runs: [{ ...keyedRun(), dependency: { route: 'keyed', producerVisits: 2, donorBytes: 4096 } }] }),
      problem: /^work: donor copy of 4096 /,
    },
    'zero work, digest unreadable': {
      sample: () => ({ ...keyedSample(), runs: [idleRun()], overlay: { unknown: 'planted-unreadable' } }),
      problem: /^UNKNOWN: work: .*planted-unreadable/,
    },
    'zero work, digest changed': {
      sample: () => ({ ...keyedSample(), runs: [idleRun()],
        overlay: { dataVersion: { before: 1, after: 2 }, before: digest(1), after: digest(9), changed: true } }),
      problem: /^work: counter defect: .*"rows":\[\{"nodes":1\},\{"nodes":9\}\]/,
    },
    'zero work, digest unchanged': {
      sample: () => ({ ...keyedSample(), runs: [idleRun()],
        overlay: { dataVersion: { before: 1, after: 1 }, before: digest(1), after: digest(1), changed: false } }),
      problem: /^work: S-i: /,
    },
  };

  for (const [name, planted] of Object.entries(CLEAN)) {
    test(`incremental planted clean: ${name}`, () => {
      const problems = cell(planted);
      expect(problems, `${name}: ${problems.join(' | ')}`).toEqual([]);
    });
  }
  for (const [name, planted] of Object.entries(PLANTED)) {
    test(`incremental planted: ${name}`, () => {
      const problems = cell(planted);
      expect(problems, `${name}: ${problems.join(' | ')}`).toEqual([expect.stringMatching(planted.problem)]);
    });
  }
});
