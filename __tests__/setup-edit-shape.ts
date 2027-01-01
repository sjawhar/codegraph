// Edit-shape exits under vitest (R9 repair plan section 5, PR b1).
// Before each test this sets, for the engine and for any child it spawns:
// - CODEGRAPH_EDIT_SHAPE_TEST_FILE / _TEST_NAME: the test's identity, as the
//   JSON reporter prints it (repository-relative file, `fullName`);
// - CODEGRAPH_EDIT_SHAPE_PENDING: the reasons `edit-shape-pending.json` allows
//   for this test, so strict mode does not throw for them;
// - CODEGRAPH_EDIT_SHAPE_REACHED: a file the engine appends each reached
//   pending reason to.
// After each test, a pending entry the test did not reach fails it, so the
// list cannot keep stale rows. Census mode (CODEGRAPH_EDIT_SHAPE_CENSUS) skips
// that check: it records every exit and throws for none.
// Outside a test (a beforeAll or afterAll of the file, at any depth) the same
// variables name the file and the testName HOOKS, so a pending entry with that
// testName covers an exit in the file's hooks; after the file, a HOOKS entry
// its hooks did not reach fails the file.
// No entry may be stale: at load, every entry's test file must exist; after a
// file, every entry for that file must name a test the file collected, in any
// mode (skipped, todo and `-t`-filtered tests count), so a run of some files
// or of one test reports nothing for the rest.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';

interface PendingEntry { reason: string; testFile: string; testName: string; closedBy: string }

/** The testName of a pending entry for an exit in the hooks of its file, where no test runs. */
const HOOKS = '(hooks)';

const root = path.resolve(__dirname, '..');
// A test of this setup points it at its own list; every other run reads the repository's.
const listPath = process.env.CODEGRAPH_EDIT_SHAPE_PENDING_LIST ?? path.join(__dirname, 'edit-shape-pending.json');
const entries: PendingEntry[] = JSON.parse(fs.readFileSync(listPath, 'utf8'));
if (!Array.isArray(entries) || !entries.every(entry => ['reason', 'testFile', 'testName', 'closedBy']
  .every(key => typeof (entry as unknown as Record<string, unknown>)[key] === 'string' &&
    (entry as unknown as Record<string, string>)[key] !== ''))) {
  throw new Error(`${listPath}: each entry needs reason, testFile, testName and closedBy (the pull request that closes it)`);
}
const missingFiles = [...new Set(entries.map(entry => entry.testFile))].filter(file => !fs.existsSync(path.join(root, file)));
if (missingFiles.length) {
  throw new Error(`${listPath}: the test file of each entry must exist; missing: ${missingFiles.join(', ')}`);
}

/** Who runs now (a test, or the file's hooks), the reasons the list allows it, and the file the engine appends reached reasons to. */
interface Scope { testFile: string; testName: string; pending: string[]; reached: string }

let hooks: Scope | undefined;
let current: Scope | undefined;

/** The JSON reporter's fullName: the titles of the enclosing suites and the test, joined by one space. */
function fullName(task: { name: string; suite?: { name: string; suite?: unknown } }): string {
  const titles: string[] = [];
  let iter = task.suite as { name: string; suite?: unknown } | undefined;
  while (iter) { titles.push(iter.name); iter = iter.suite as typeof iter; }
  return [...titles.reverse(), task.name].join(' ');
}

/** The fullName of every test under `tasks`, in any mode: skipped, todo and `-t`-filtered tests are collected too. */
function collectedNames(tasks: readonly unknown[], names = new Set<string>()): Set<string> {
  for (const task of tasks as Array<{ type: string; tasks?: unknown[] }>) {
    if (task.type === 'test') names.add(fullName(task as never));
    if (task.tasks) collectedNames(task.tasks, names);
  }
  return names;
}

function relativeFile(filepath: string): string {
  return path.relative(root, filepath).split(path.sep).join('/');
}

function open(testFile: string, testName: string): Scope {
  const pending = entries.filter(entry => entry.testFile === testFile && entry.testName === testName).map(entry => entry.reason);
  const reached = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-edit-shape-')), 'reached');
  fs.writeFileSync(reached, '');
  return { testFile, testName, pending, reached };
}

function expose(scope: Scope | undefined): void {
  if (!scope) {
    for (const name of ['TEST_FILE', 'TEST_NAME', 'PENDING', 'REACHED']) delete process.env[`CODEGRAPH_EDIT_SHAPE_${name}`];
    return;
  }
  process.env.CODEGRAPH_EDIT_SHAPE_TEST_FILE = scope.testFile;
  process.env.CODEGRAPH_EDIT_SHAPE_TEST_NAME = scope.testName;
  process.env.CODEGRAPH_EDIT_SHAPE_PENDING = JSON.stringify(scope.pending);
  process.env.CODEGRAPH_EDIT_SHAPE_REACHED = scope.reached;
}

/** The scope's pending reasons that nothing appended to its reached file; none in census mode. */
function unreached(scope: Scope): string[] {
  if (process.env.CODEGRAPH_EDIT_SHAPE_CENSUS) return [];
  const seen = new Set(fs.readFileSync(scope.reached, 'utf8').split('\n').filter(Boolean));
  return scope.pending.filter(reason => !seen.has(reason));
}

function close(scope: Scope): void {
  fs.rmSync(path.dirname(scope.reached), { recursive: true, force: true });
}

// vitest 4 passes a hook's fixtures first (a destructuring pattern is required) and the File, for a root hook, second.
beforeAll(({}, suite) => {
  hooks = open(relativeFile(suite.file.filepath), HOOKS);
  expose(hooks);
});

beforeEach(({ task }) => {
  current = open(relativeFile(task.file.filepath), fullName(task as never));
  expose(current);
});

afterEach(() => {
  const scope = current;
  current = undefined;
  if (!scope) return;
  try {
    const missed = unreached(scope);
    if (missed.length) {
      throw new Error(`edit-shape-pending.json lists ${missed.join(', ')} for this test, and the test did not reach it: remove the entry`);
    }
  } finally {
    close(scope);
    expose(hooks);
  }
});

afterAll(({}, suite) => {
  const scope = hooks;
  hooks = undefined;
  try {
    const problems: string[] = [];
    if (!process.env.CODEGRAPH_EDIT_SHAPE_CENSUS) {
      const file = relativeFile(suite.file.filepath);
      const collected = collectedNames(suite.file.tasks);
      for (const entry of entries) {
        if (entry.testFile !== file || entry.testName === HOOKS || collected.has(entry.testName)) continue;
        problems.push(`edit-shape-pending.json lists ${entry.reason} for "${entry.testName}", and this file has no test of that name: fix or remove the entry`);
      }
    }
    const missed = scope ? unreached(scope) : [];
    if (missed.length) {
      problems.push(`edit-shape-pending.json lists ${missed.join(', ')} for the hooks of this file, and they did not reach it: remove the entry`);
    }
    if (problems.length) throw new Error(problems.join('\n'));
  } finally {
    if (scope) close(scope);
    expose(undefined);
  }
});
