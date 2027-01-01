import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { isGoAssertedLocal, isGoLocallyBound } from '../src/resolution/name-matcher';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';

// goSourceFacts shares a Go file's scope index and assertion bindings by the
// identity of its line array, so that witnessed views of one resolver scan a
// file once. Only a resolver-owned snapshot (isResolutionFileLineSnapshot) may
// be shared that way: any other frozen array can return changed values through
// an indexed getter, and a fresh context that reads changed lines must not get
// the facts of the old lines. INFRA-6812, found by part a's R5 review.

let root: string;
let database: DatabaseConnection;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-frozen-lines-'));
  database = DatabaseConnection.initialize(path.join(root, 'test.db'));
});

afterEach(() => {
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A frozen copy of `source` whose line `at` is read through a getter. */
function frozenWithGetter(source: string[], at: number): string[] {
  const lines = source.slice();
  Object.defineProperty(lines, at, { enumerable: true, get: () => source[at] });
  Object.freeze(lines);
  return lines;
}

/** A new context, so no per-context memo holds the file: only a shared cache can answer. */
function freshContext(lines: string[]): ResolutionContext {
  const context = new ReferenceResolver(root, new QueryBuilder(database.getDb())).getResolutionContext();
  context.getFileLines = () => lines;
  return context;
}

const helperCall: UnresolvedRef = {
  fromNodeId: 'caller', referenceName: 'helper', referenceKind: 'calls',
  filePath: 'caller.go', language: 'go', line: 4, column: 1,
};
const helperSource = () => ['package sample', 'func caller() {', '\thelper := func() {}', '\thelper()', '}', ''];

it('goScopeIndex: a fresh context reads a changed local from a frozen array with a getter', () => {
  const source = helperSource();
  const lines = frozenWithGetter(source, 2);
  expect(isGoLocallyBound(helperCall, freshContext(lines))).toBe(true);
  source[2] = '\tother := func() {}';
  expect(lines[2]).toBe('\tother := func() {}');
  expect(isGoLocallyBound(helperCall, freshContext(lines))).toBe(false);
});

it('goAssertionBindings: a fresh context reads a changed assertion from a frozen array with a getter', () => {
  const source = ['package sample', 'func caller(v any, existing error) {', '\tfmt := existing', '\tfmt.Error()', '}'];
  const lines = frozenWithGetter(source, 2);
  const call = { ...helperCall, referenceName: 'fmt.Error' };
  expect(isGoAssertedLocal('fmt', call, freshContext(lines))).toBe(false);
  source[2] = '\tfmt := v.(error)';
  expect(lines[2]).toBe('\tfmt := v.(error)');
  expect(isGoAssertedLocal('fmt', call, freshContext(lines))).toBe(true);
});

it('control: the same change in a plain (unfrozen) array is read again by a fresh context', () => {
  const source = helperSource();
  expect(isGoLocallyBound(helperCall, freshContext(source))).toBe(true);
  source[2] = '\tother := func() {}';
  expect(isGoLocallyBound(helperCall, freshContext(source))).toBe(false);
});
