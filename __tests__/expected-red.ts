/**
 * Expected failures that check their reason on every run (INFRA-6812, R9 repair
 * plan, section 1, "Test files land first").
 *
 * A red test lands before the pull request that fixes it, so CI runs it from
 * the start. Each test file lists its red tests in one table, keyed by the
 * test's own title (vitest's `task.name`, without the describe path): the pull
 * request that turns the test green, and a pattern the failure message must
 * match. `expectedRedTest(table)` returns the file's `test`; every body runs
 * under one rule:
 * - the body passes: the test fails with "turned green, remove the entry in <PR>";
 * - the body throws an error whose message matches the entry's pattern: the test
 *   passes and records `meta.expectedRed = { pr, matched }`, which vitest's JSON
 *   reporter prints for the test;
 * - any other error is rethrown, and a timeout fails the test as usual (vitest
 *   raises it outside the body).
 * A test with no entry runs unchanged. `test.fails` is not used: vitest 4
 * turns every non-pass `.fails` result into a pass, a timeout included.
 *
 * A result reader counts a test with the mark as an expected failure, never as
 * a green, and a listed test without the mark as UNKNOWN.
 * `expectedRedTableTest(table)` adds the test that fails when an entry names
 * no test of the file, or more than one, and it prints the table in its own
 * `meta.expectedRedTable` so a reader of the JSON report knows which tests
 * must carry the mark.
 *
 * vitest 4.1.11 behaviour this relies on (read in its dist source):
 * - a plain body is called with the test context, whose `task` is the test and
 *   whose `task.context` is that context (`@vitest/runner/dist/chunk-artifact.js`
 *   `createTestContext`, `context.task = test`; `withFixtures` calls `fn(context)`);
 * - a `test.each` body is called with the case values only (`taskFn.each`,
 *   `() => handler(...items)`), so the running test is read from
 *   `TestRunner.getCurrentTest()` (`vitest/dist/chunks/test.*.js`,
 *   `static getCurrentTest = getCurrentTest`), set before the body runs;
 * - `each`, `runIf` and `skipIf` read the chain from `this`
 *   (`getChainableContext(this)`; `condition ? this : this.skip`), so they are
 *   called on the original `test`;
 * - `task.meta` reaches the reporter with each task update, and the JSON
 *   reporter prints it per test (`assertionResults[].meta`).
 */
import { expect, test as vitestTest, TestRunner } from 'vitest';

export interface ExpectedRed {
  /** The pull request (plan PR name) that turns the test green and deletes this entry. */
  readonly pr: string;
  /** The failure the test must show until then: route, work or parity, with its message text. */
  readonly reason: RegExp;
}

export type ExpectedRedTable = Readonly<Record<string, ExpectedRed>>;

export const EXPECTED_RED_TABLE_TEST = 'expected-red table: every entry names one test of this file';

type Body = (...args: unknown[]) => unknown;
type TaskLike = {
  name: string; type: string; concurrent?: boolean; context?: unknown;
  tasks?: TaskLike[]; meta: Record<string, unknown>; file: TaskLike;
};

/** The running test: from the context vitest passes a plain body, else (a `test.each` body) the runner's current test. */
function runningTest(args: readonly unknown[]): TaskLike {
  const first = args[0] as { task?: TaskLike } | null | undefined;
  const context = (typeof first === 'function' || typeof first === 'object') && first?.task?.context === first ? first.task : undefined;
  const task = context ?? (TestRunner.getCurrentTest() as unknown as TaskLike | undefined);
  if (!task || task.type !== 'test') throw new Error('expected-red: no current test');
  if (!context && task.concurrent) throw new Error(`expected-red: a concurrent test.each case cannot name its test: ${task.name}`);
  return task;
}

function guard(table: ExpectedRedTable, body: Body): Body {
  // No declared parameters, so vitest passes the context or the case values
  // through `arguments` without reading a fixture list from this function.
  return async function (this: unknown) {
    const args = [...arguments];
    const task = runningTest(args);
    const entry = Object.hasOwn(table, task.name) ? table[task.name] : undefined;
    if (!entry) return body.apply(this, args);
    try {
      await body.apply(this, args);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!entry.reason.test(text)) throw error;
      // PLANT 4: the mark is not written for one matched entry.
      if (task.name !== 'a later reader of import-resolver luaFileBasenameIndexes sees the change through the keyed patch') task.meta.expectedRed = { pr: entry.pr, matched: text.slice(0, 2000) };
      return;
    }
    throw new Error(`turned green, remove the entry in ${entry.pr}: ${task.name}`);
  };
}

/** The registration arguments with the body (the one function after the name) under the guard. */
function guarded(table: ExpectedRedTable, args: readonly unknown[]): unknown[] {
  return args.map((arg, index) => (index > 0 && typeof arg === 'function' ? guard(table, arg as Body) : arg));
}

// Modifiers that would register a test without the guard.
const UNGUARDED: Record<string, true> = {
  skip: true, only: true, todo: true, fails: true, concurrent: true, sequential: true, for: true, extend: true, scoped: true, override: true,
};

function wrapTest<T extends object>(base: T, table: ExpectedRedTable): T {
  return new Proxy(base, {
    apply(target, thisArg, args: unknown[]) {
      return Reflect.apply(target as Body, thisArg, guarded(table, args));
    },
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property === 'each') {
        return (...cases: unknown[]) => {
          const register = Reflect.apply(value as Body, target, cases) as Body;
          return (...args: unknown[]) => register(...guarded(table, args));
        };
      }
      if (property === 'runIf' || property === 'skipIf') {
        return (condition: unknown) => wrapTest(Reflect.apply(value as Body, target, [condition]) as object, table);
      }
      if (typeof property === 'string' && Object.hasOwn(UNGUARDED, property)) {
        throw new Error(`expected-red: test.${property} would register a test without the expected-red guard`);
      }
      return value;
    },
  });
}

/** The `test` of a file with an expected-red table: every body runs under the guard. */
export function expectedRedTest(table: ExpectedRedTable): typeof vitestTest {
  return wrapTest(vitestTest, table);
}

/** The table test: every entry names exactly one test of this file. */
export function expectedRedTableTest(table: ExpectedRedTable): void {
  vitestTest(EXPECTED_RED_TABLE_TEST, context => {
    const task = context.task as unknown as TaskLike;
    task.meta.expectedRedTable = Object.fromEntries(Object.entries(table).map(([name, entry]) => [name, entry.pr]));
    const counts = new Map<string, number>();
    const walk = (tasks: readonly TaskLike[]) => {
      for (const child of tasks) {
        if (child.type === 'test') counts.set(child.name, (counts.get(child.name) ?? 0) + 1);
        if (child.tasks) walk(child.tasks);
      }
    };
    walk(task.file.tasks ?? []);
    const names = Object.keys(table);
    expect(counts.size, 'the file declares tests besides this one').toBeGreaterThan(1);
    expect({
      missing: names.filter(name => !counts.has(name)),
      repeated: names.filter(name => (counts.get(name) ?? 0) > 1),
      // `lastIndex` makes a global or sticky pattern match every other run.
      stateful: names.filter(name => table[name]!.reason.global || table[name]!.reason.sticky),
    }, 'expected-red entries without exactly one test of that name').toEqual({ missing: [], repeated: [], stateful: [] });
  });
}
