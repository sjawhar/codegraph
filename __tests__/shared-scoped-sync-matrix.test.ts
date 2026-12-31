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
 *   evaluation and visits no raw references.
 * Each failure message starts with its category: `route:`, `work:`,
 * `parity:`, `sync:`, `fixture:` (the fixture does not exercise its shape) or
 * `UNKNOWN:` (the check could not read what it checks).
 *
 * Two comparisons the 02:47Z run classified as diagnostics, not findings, are
 * logged as R9_MATRIX_DIAGNOSTIC lines and do not fail a test: the whole edge
 * sequence ordered by numeric row ID (ruling 136 section 6 replaced that
 * comparator), and the name vocabulary inside phase snapshots (the reader's
 * vocabulary in the reopened publication is asserted).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { checkOrigins, compareRows, compareSearchIndexes } from '../scripts/shared-graph/rows.mjs';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import type { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { ReferenceResolver } from '../src/resolution';
import * as eventEmitter from '../src/resolution/event-emitter-synthesizer';
import { SHARED_HAS_DELTA_KEY } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { shapes, type MatrixShape, type Row, type WitnessDb } from './shared-scoped-sync-matrix-shapes';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const PHASES = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
const STEPS = ['before', 'first', 'second', 'revert-second', 'revert-first'] as const;
const VERSIONS = [0, 1, 2, 1, 0];
const STEP_TIMEOUT = 600_000;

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
  tablesWritten?: number;
  error?: string;
}

interface Sample {
  runs: ReplayRun[];
  attempts: number;
  derived: number;
  generation?: string;
  syncError?: string;
  parse: string[];
  phaseDirectory?: string;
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
      entry.tablesWritten = Object.values(result.publication?.work.tables ?? {}).reduce((sum, table) => sum + (table.written ?? 0), 0);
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
  writeFiles(root, { '.gitignore': '.codegraph*/\n', 'fixture_anchor.py': 'def fixtureAnchor():\n    return 9\n',
    'fixture_object.ts': `export const fixtureObject = {\n${Array.from({ length: 12 }, (_, i) => `  fixtureMember${i}: ${i},`).join('\n')}\n};\n`,
    'overlay_anchor.py': 'def overlayBefore():\n    return 8\n', ...source });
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
  try {
    observation = sample;
    sample.generation = await withEnv(settings, () => syncShared(fixture.checkout));
  } catch (error) {
    const state = error && typeof error === 'object' && 'state' in error ? String(error.state) : 'unclassified';
    sample.syncError = `${state}: ${message(error)}`;
  } finally { observation = undefined; }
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

// The 02:47Z driver's ordered stream: rows in numeric ID order on both sides.
function orderedRows(db: WitnessDb, namespace: string, table: string, fields: string): Row[] {
  return db.prepare(`SELECT ${fields} FROM ${namespace}.${table} ORDER BY abs(id), id DESC`).all().map(row => {
    const payload: Row = { ...row };
    for (const key of ['metadata', 'candidates']) {
      if (typeof payload[key] === 'string') payload[key] = JSON.parse(payload[key] as string);
    }
    return payload;
  });
}

function compareOrdered(wanted: WitnessDb, observed: WitnessDb, schema: string, table: string, fields: string): number {
  const expected = orderedRows(wanted, 'main', table, fields);
  const actual = orderedRows(observed, schema, table, fields);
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
      'file_path,from_node_id,reference_name,reference_kind,language,line,col,status,json(candidates) AS candidates'));
    this.diagnostic(`${event} ordered-payload/edges (numeric ID order)`, () => compareOrdered(wanted, observed, schema, 'edges',
      'source,target,kind,line,col,provenance,json(metadata) AS metadata'));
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
 * checkout against the step's fresh index. Stdout, stderr and the exit status
 * must be byte-equal; the multiset label and the cost go to the log.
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

/** The route and work assertions of the 02:47Z driver's `incremental-completion` check. */
function incremental(sample: Sample, fixture: Fixture, shape: MatrixShape, cleared: boolean): string[] {
  if (sample.syncError) return [`sync: the sync threw ${sample.syncError}`];
  const problems: string[] = [];
  if (sample.generation !== fixture.generation) {
    problems.push(`sync: published generation ${sample.generation}, expected ${fixture.generation}`);
  }
  if (cleared) {
    if (sample.runs.length) problems.push(`route: a full restore to the base ran ${sample.runs.length} replay(s); it needs none`);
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
    problems.push(`work: no positive graph or producer work ${JSON.stringify(dependency)}`);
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
        fixture.write({ 'overlay_anchor.py': 'def overlayAfter():\n    return 8\n' });
        const established = await observeSync(fixture, `${this.id}-establish`, false);
        if (established.generation !== fixture.generation) {
          throw new Error(`UNKNOWN: the overlay setup sync did not publish (${established.syncError ?? established.generation})`);
        }
        await withEnv(fixture.environment, () => {
          const opened = reopen(fixture, 1);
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
      try { cliCompareStep(name, fixture, oracle, this.support, checks, evidence); }
      catch (error) { checks.parity.push(`UNKNOWN: CLI reads (cli-compare) did not run: ${message(error)}`); }

      if (measured) {
        evidence.sync = { generation: measured.generation, syncError: measured.syncError, attempts: measured.attempts,
          derived: measured.derived, parsed: measured.parse.length, runs: measured.runs };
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
        incrementalProblems = checks.fixture.length
          ? [`UNKNOWN: the fixture did not exercise its shape: ${checks.fixture.join('; ')}`]
          : incremental(measured, fixture, shape, cleared);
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
      });
    });
  }
}
