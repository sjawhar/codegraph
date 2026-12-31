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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach } from 'vitest';

interface PendingEntry { reason: string; testFile: string; testName: string; closedBy: string }

const root = path.resolve(__dirname, '..');
// A test of this setup points it at its own list; every other run reads the repository's.
const listPath = process.env.CODEGRAPH_EDIT_SHAPE_PENDING_LIST ?? path.join(__dirname, 'edit-shape-pending.json');
const entries: PendingEntry[] = JSON.parse(fs.readFileSync(listPath, 'utf8'));
if (!Array.isArray(entries) || !entries.every(entry => ['reason', 'testFile', 'testName', 'closedBy']
  .every(key => typeof (entry as unknown as Record<string, unknown>)[key] === 'string' &&
    (entry as unknown as Record<string, string>)[key] !== ''))) {
  throw new Error(`${listPath}: each entry needs reason, testFile, testName and closedBy (the pull request that closes it)`);
}

let reached: string | undefined;
let pending: string[] = [];

/** The JSON reporter's fullName: the titles of the enclosing suites and the test, joined by one space. */
function fullName(task: { name: string; suite?: { name: string; suite?: unknown } }): string {
  const titles: string[] = [];
  let iter = task.suite as { name: string; suite?: unknown } | undefined;
  while (iter) { titles.push(iter.name); iter = iter.suite as typeof iter; }
  return [...titles.reverse(), task.name].join(' ');
}

beforeEach(({ task }) => {
  const testFile = path.relative(root, task.file.filepath).split(path.sep).join('/');
  const testName = fullName(task as never);
  process.env.CODEGRAPH_EDIT_SHAPE_TEST_FILE = testFile;
  process.env.CODEGRAPH_EDIT_SHAPE_TEST_NAME = testName;
  pending = entries.filter(entry => entry.testFile === testFile && entry.testName === testName).map(entry => entry.reason);
  process.env.CODEGRAPH_EDIT_SHAPE_PENDING = JSON.stringify(pending);
  reached = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-edit-shape-')), 'reached');
  fs.writeFileSync(reached, '');
  process.env.CODEGRAPH_EDIT_SHAPE_REACHED = reached;
});

afterEach(() => {
  const file = reached;
  reached = undefined;
  if (!file) return;
  try {
    if (process.env.CODEGRAPH_EDIT_SHAPE_CENSUS) return;
    const seen = new Set(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean));
    const unreached = pending.filter(reason => !seen.has(reason));
    if (unreached.length) {
      throw new Error(`edit-shape-pending.json lists ${unreached.join(', ')} for this test, and the test did not reach it: remove the entry`);
    }
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    for (const name of ['TEST_FILE', 'TEST_NAME', 'PENDING', 'REACHED']) delete process.env[`CODEGRAPH_EDIT_SHAPE_${name}`];
  }
});
