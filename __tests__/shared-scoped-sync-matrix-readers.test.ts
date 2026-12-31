/**
 * T9: after each shared sync of the ruling 136 matrix, the readers return what
 * they return from a fresh index of the same tree (INFRA-6812, R9 repair plan
 * 2.5 last paragraph and 7.1 T9; tester item 3).
 *
 * Every shape of `shared-scoped-sync-matrix-shapes.ts` runs from a clean base
 * and from an existing overlay through the five matrix steps (before, first,
 * second, revert-second, revert-first), with the fixture, edits and sync calls
 * of `shared-scoped-sync-matrix.test.ts`. After each step two readers answer
 * from the shared checkout and from a fresh standalone index of the same tree:
 * - `codegraph context <names> --format json --no-code`, and
 * - `codegraph explore <names>`,
 * where <names> are the symbol names that this run's fresh indexes have shown
 * so far in the shape's files and the fixture's anchor files, so a symbol an
 * edit removed stays in the query. The readers run in process through the
 * calls the CLI makes (`openIndexToRead`, `buildContext` and
 * `ToolHandler.execute` in `src/bin/codegraph.ts`); a test on each clean run's
 * first edit checks that the CLI prints the same bytes on both sides.
 *
 * The two answers must be byte-equal. A difference fails with
 * `parity: T9 <reader> differs from a fresh index (<label>)`, where the label is
 * `order-only` when both answers hold the same JSON values or text lines in
 * another order, `content` otherwise, and `shared-error` when only the shared
 * read failed. Only what a reader returns is compared, never storage order.
 * Other failures start with `sync:` (the step's sync threw) or `UNKNOWN:` (the
 * setup failed, the fresh read failed, two fresh reads differ, or the fresh
 * answer names none of this step's symbols).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, describe, test } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { ToolHandler } from '../src/mcp/tools';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { generationDirectory } from '../src/shared/store';
import { shapes, type MatrixShape } from './shared-scoped-sync-matrix-shapes';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const STEPS = ['before', 'first', 'second', 'revert-second', 'revert-first'] as const;
const STEP_TIMEOUT = 600_000;
const READERS = ['context', 'explore'] as const;
type Reader = (typeof READERS)[number];
const READER_LABEL: Record<Reader, string> = { context: 'context JSON', explore: 'explore text' };
/** The fixture's own symbol files (see `createFixture`), read at every step besides the shape's files. */
const ANCHOR_FILES = ['fixture_anchor.py', 'overlay_anchor.py'];

type Environment = Record<string, string | undefined>;

interface Fixture {
  directory: string;
  root: string;
  checkout: SharedCheckout;
  generation: string;
  environment: Environment;
}

/** One reader's answer: its text, and whether the read failed. */
interface Answer {
  text: string;
  failed: false | 'tool-error' | 'threw';
}

type Answers = Record<Reader, Answer>;

interface StepResult {
  /** Per reader: the problem, or null when the shared answer equals the fresh one. */
  readers: Record<Reader, string | null>;
  /** The CLI check of the in-process reads (clean runs' first step), else undefined. */
  method?: string | null;
}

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

/** The matrix's fixture: the same files, git history, base build and init. */
async function createFixture(id: string, source: Record<string, string>): Promise<Fixture> {
  // A real path, so the shared root (git's top level) and the fresh root are the same string.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-r9-t9-${id}-`)));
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
    if (checkout.root !== root) throw new Error(`UNKNOWN: shared root ${checkout.root}, fixture root ${root}`);
    const manifest = await buildBase(repo);
    if (manifest.commit !== commit) throw new Error(`UNKNOWN: base built ${manifest.commit}, expected ${commit}`);
    const initialized = await initShared(checkout);
    if (initialized !== manifest.generation) throw new Error(`UNKNOWN: init published ${initialized}, expected ${manifest.generation}`);
    fs.accessSync(path.join(generationDirectory(checkout.repoDir, manifest.generation), 'codegraph.db'));
    return { checkout, generation: manifest.generation };
  });
  return { directory, root, checkout, generation, environment };
}

/** A fresh standalone index of the tree, as the matrix builds it; returns its reader environment and database. */
async function fresh(fixture: Fixture, label: string): Promise<{ environment: Environment; database: string }> {
  const dir = `.codegraph-fresh-${label}`;
  const database = await withEnv({ ...fixture.environment, CODEGRAPH_DIR: dir }, async () => {
    const graph = await CodeGraph.init(fixture.root);
    try {
      const index = await graph.indexAll();
      if (!(index.success && index.filesIndexed > 0 && index.filesErrored === 0)) {
        throw new Error(`UNKNOWN: fresh graph ${index.filesIndexed} indexed, ${index.filesErrored} errored`);
      }
      return getDatabasePath(fixture.root);
    } finally { graph.close(); }
  });
  // The matrix's CLI environment for the fresh side: no shared configuration, the fresh index directory.
  return { database, environment: { ...fixture.environment, XDG_CONFIG_HOME: path.join(fixture.directory, 'empty-config'),
    CODEGRAPH_SHARED_DIR: path.join(fixture.directory, 'empty-store'), CODEGRAPH_DIR: dir } };
}

/** Symbol names of the given files in an index, sorted. */
function symbolNames(database: string, files: string[]): string[] {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare(`SELECT DISTINCT name FROM nodes WHERE file_path IN (${files.map(() => '?').join(', ')})
      AND kind NOT IN ('file', 'import', 'export', 'parameter') ORDER BY name`).all(...files).map(row => String(row.name));
  } finally { db.close(); }
}

/** The CLI's two reads on one open graph: `context --format json --no-code` and `explore`. */
async function answer(graph: CodeGraph, query: string): Promise<Answers> {
  let context: Answer;
  try {
    const built = await graph.buildContext(query, { format: 'json', includeCode: false });
    context = { text: typeof built === 'string' ? built : JSON.stringify(built, null, 2), failed: false };
  } catch (error) { context = { text: message(error), failed: 'threw' }; }
  let explore: Answer;
  try {
    const result = await new ToolHandler(graph).execute('codegraph_explore', { query });
    explore = { text: result.content[0]?.text ?? '', failed: result.isError ? 'tool-error' : false };
  } catch (error) { explore = { text: message(error), failed: 'threw' }; }
  return { context, explore };
}

/** The CLI's `openIndexToRead` for a shared checkout. */
function readShared(fixture: Fixture, query: string): Promise<Answers> {
  return withEnv(fixture.environment, async () => {
    const checkout = sharedCheckout(fixture.root);
    if (!checkout) throw new Error('UNKNOWN: the shared reader did not bind to the store');
    const { graph, status } = CodeGraph.openShared(checkout);
    if (!graph) throw new Error(`UNKNOWN: the shared reader did not open: ${JSON.stringify(status)}`);
    try { return await answer(graph, query); } finally { graph.destroy(); }
  });
}

/** The CLI's `openIndexToRead` for a standalone index. */
function readFresh(fixture: Fixture, environment: Environment, query: string): Promise<Answers> {
  return withEnv(environment, async () => {
    if (sharedCheckout(fixture.root)) throw new Error('UNKNOWN: the fresh reader bound to the shared store');
    const graph = await CodeGraph.open(fixture.root, { readOnly: true });
    try { return await answer(graph, query); } finally { graph.destroy(); }
  });
}

/** Arrays sorted by their members' JSON, at every depth: equal for two values that differ only in order. */
function orderless(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderless).map(item => JSON.stringify(item)).sort();
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, orderless(item)]));
  }
  return value;
}

function sameMembers(reader: Reader, wanted: string, actual: string): boolean {
  if (reader === 'explore') return isDeepStrictEqual(wanted.split('\n').sort(), actual.split('\n').sort());
  try { return isDeepStrictEqual(orderless(JSON.parse(wanted)), orderless(JSON.parse(actual))); } catch { return false; }
}

/** The reader's problem at this step, or null when the shared answer equals the fresh one. */
function compare(reader: Reader, names: { query: string[]; current: string[] }, wanted: Answer, again: Answer, actual: Answer): string | null {
  const label = READER_LABEL[reader];
  if (wanted.failed) return `UNKNOWN: T9 ${label}: the fresh read failed (${wanted.failed}): ${wanted.text.slice(0, 400)}`;
  if (again.text !== wanted.text || again.failed !== wanted.failed) return `UNKNOWN: T9 ${label}: two reads of the fresh index differ`;
  const shown = reader === 'context'
    ? (JSON.parse(wanted.text) as { nodes?: { name?: string }[] }).nodes?.some(node => names.current.includes(String(node.name)))
    : names.current.some(name => wanted.text.includes(name));
  if (!shown) return `UNKNOWN: T9 ${label}: the fresh answer names none of ${JSON.stringify(names.current)}`;
  if (actual.text === wanted.text && actual.failed === wanted.failed) return null;
  const kind = actual.failed ? 'shared-error' : sameMembers(reader, wanted.text, actual.text) ? 'order-only' : 'content';
  const expected = wanted.text.split('\n'), observed = actual.text.split('\n');
  const first = expected.findIndex((line, i) => line !== observed[i]);
  const at = first === -1 ? Math.min(expected.length, observed.length) : first;
  return `parity: T9 ${label} differs from a fresh index (${kind}): ${expected.length}/${observed.length} lines, first difference at line ${at + 1}: `
    + `fresh ${JSON.stringify(expected[at]?.slice(0, 300) ?? null)}, shared ${JSON.stringify(observed[at]?.slice(0, 300) ?? null)}; `
    + `query ${JSON.stringify(names.query)}`;
}

/** One CLI read (the matrix's `cliRead` environment), printed bytes and exit status. */
function cli(fixture: Fixture, environment: Environment, args: string[]): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [BIN, ...args, '--path', fixture.root], {
    cwd: fixture.root, env: { ...process.env, ...environment, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' },
    timeout: 120_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(`UNKNOWN: T9 method: the CLI did not run: ${message(result.error)}`);
  return { stdout: result.stdout, status: result.status };
}

/** Whether the CLI prints, for both readers on both sides, what the in-process reads returned. */
function methodCheck(fixture: Fixture, sides: [string, Environment, Answers][], names: string[]): string | null {
  const problems: string[] = [];
  for (const [side, environment, answers] of sides) {
    const context = cli(fixture, environment, ['context', ...names, '--format', 'json', '--no-code']);
    if (context.status !== 0 || context.stdout !== `${answers.context.text}\n`) {
      problems.push(`${side} context: CLI status ${context.status}, ${context.stdout.length} bytes; in process ${answers.context.text.length + 1} bytes`);
    }
    const explore = cli(fixture, environment, ['explore', ...names]);
    if (explore.status !== (answers.explore.failed ? 1 : 0) || explore.stdout !== `${answers.explore.text}\n`) {
      problems.push(`${side} explore: CLI status ${explore.status}, ${explore.stdout.length} bytes; in process ${answers.explore.text.length + 1} bytes`);
    }
  }
  return problems.length ? `UNKNOWN: T9 method: the in-process reads differ from the CLI: ${problems.join('; ')}` : null;
}

class ReaderRun {
  private readonly results: Promise<StepResult>[] = [];
  private fixture?: Fixture;
  private setupError?: string;
  private readonly seen = new Set<string>();
  private readonly id: string;
  private readonly files: string[];
  private readonly changes: (Record<string, string | null> | null)[];

  constructor(private readonly shape: MatrixShape, private readonly predecessor: 'clean' | 'overlay') {
    this.id = `${shape.id}-${predecessor}`;
    const support = [...new Set(shape.edits.flatMap(edit => Object.keys(edit)))];
    this.files = [...new Set([...support, ...(shape.unchanged ?? []), ...ANCHOR_FILES])];
    const first = { ...shape.initial, ...shape.edits[0] };
    const restore = (source: Record<string, string | null>) => Object.fromEntries(support.map(file => [file, source[file] ?? null]));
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
      if (this.predecessor === 'overlay') {
        writeFiles(fixture.root, { 'overlay_anchor.py': 'def overlayAfter():\n    return 8\n' });
        const generation = await withEnv(fixture.environment, () => syncShared(fixture.checkout));
        if (generation !== fixture.generation) throw new Error(`UNKNOWN: the overlay setup sync published ${generation}`);
      }
    } catch (error) {
      this.setupError = message(error);
    }
  }

  private async run(index: number): Promise<StepResult> {
    const name = `${this.shape.id} ${this.predecessor} ${STEPS[index]}`;
    const fixture = this.fixture;
    const allUnknown = (problem: string): StepResult => ({ readers: { context: problem, explore: problem }, method: problem });
    if (this.setupError !== undefined || !fixture) return allUnknown(`UNKNOWN: setup failed: ${this.setupError ?? 'no fixture'}`);
    const started = Date.now();
    const evidence: Record<string, unknown> = { test: name };
    let result: StepResult;
    try {
      const change = this.changes[index];
      if (change) writeFiles(fixture.root, change);
      const oracle = await fresh(fixture, `${this.id}-${STEPS[index]}`);
      let syncError: string | undefined;
      if (index > 0) {
        try { evidence.generation = await withEnv(fixture.environment, () => syncShared(fixture.checkout)); }
        catch (error) {
          const state = error && typeof error === 'object' && 'state' in error ? String(error.state) : 'unclassified';
          syncError = `${state}: ${message(error)}`;
        }
      }
      const current = symbolNames(oracle.database, this.files);
      for (const symbol of current) this.seen.add(symbol);
      const names = { query: [...this.seen].sort(), current };
      const query = names.query.join(' ');
      const shared = await readShared(fixture, query);
      const wanted = await readFresh(fixture, oracle.environment, query);
      const again = await readFresh(fixture, oracle.environment, query);
      evidence.names = names;
      evidence.syncError = syncError;
      const readers = Object.fromEntries(READERS.map(reader => [reader, syncError
        ? `sync: the step's sync threw ${syncError}`
        : compare(reader, names, wanted[reader], again[reader], shared[reader])])) as Record<Reader, string | null>;
      // Digests let a reader of the log see which steps changed each answer.
      const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
      evidence.readers = Object.fromEntries(READERS.map(reader => [reader, {
        equal: shared[reader].text === wanted[reader].text, failed: [wanted[reader].failed, shared[reader].failed],
        bytes: [wanted[reader].text.length, shared[reader].text.length],
        sha256: [digest(wanted[reader].text), digest(shared[reader].text)] }]));
      result = { readers };
      if (index === 1 && this.predecessor === 'clean') {
        result.method = methodCheck(fixture, [['shared', fixture.environment, shared], ['fresh', oracle.environment, wanted]], names.query);
      }
    } catch (error) {
      result = allUnknown(message(error).startsWith('UNKNOWN') ? message(error) : `UNKNOWN: step failed: ${message(error)}`);
    }
    evidence.ms = Date.now() - started;
    console.log(`R9_T9_STEP ${JSON.stringify({ ...evidence, problems: result.readers, method: result.method })}`);
    return result;
  }
}

for (const shape of shapes) {
  for (const predecessor of ['clean', 'overlay'] as const) {
    describe.runIf(process.platform === 'linux')(`${shape.id} from a ${predecessor} predecessor: readers (T9)`, () => {
      const run = new ReaderRun(shape, predecessor);
      afterAll(() => run.dispose());
      STEPS.forEach((step, index) => {
        const name = `${shape.id} ${predecessor} ${step}`;
        for (const reader of READERS) {
          test(`${name}: ${READER_LABEL[reader]} matches a fresh index (T9)`, async () => {
            const problem = (await run.step(index)).readers[reader];
            if (problem) throw new Error(problem);
          }, STEP_TIMEOUT);
        }
        if (index === 1 && predecessor === 'clean') {
          test(`${name}: the in-process reads print what the CLI prints (T9 method)`, async () => {
            const problem = (await run.step(index)).method;
            if (problem === undefined) throw new Error('UNKNOWN: T9 method: the step ran no CLI check');
            if (problem) throw new Error(problem);
          }, STEP_TIMEOUT);
        }
      });
    });
  }
}
