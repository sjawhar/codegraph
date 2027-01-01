import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { isGoAssertedLocal } from '../src/resolution/name-matcher';
import { freezeResolutionFileLines, type UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';

let root: string;
let database: DatabaseConnection;
let resolver: ReferenceResolver;
let recorder: ReferenceWitnesses;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-assertion-witness-'));
  database = DatabaseConnection.initialize(path.join(root, 'test.db'));
  resolver = new ReferenceResolver(root, new QueryBuilder(database.getDb()));
  recorder = new ReferenceWitnesses(database.getDb(), 'capture');
});

afterEach(() => {
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const goCall: UnresolvedRef = {
  fromNodeId: 'caller', referenceName: 'fmt.Println', referenceKind: 'calls',
  filePath: 'caller.go', language: 'go', line: 4, column: 1,
};

it('scans the frozen assertion bindings once while observing each fmt.Println reference', async () => {
  const refCount = 8;
  const source = ['package sample', 'import "fmt"', 'func caller() {', ...Array<string>(refCount).fill('\tfmt.Println("hi")'), '}', ''];
  fs.writeFileSync(path.join(root, goCall.filePath), source.join('\n'));
  const lines = resolver.getResolutionContext().getFileLines!(goCall.filePath)!;
  let scans = 0;
  Object.defineProperty(lines, Symbol.iterator, {
    value(this: string[]) {
      scans++;
      return Array.prototype[Symbol.iterator].call(this);
    },
  });
  freezeResolutionFileLines(lines);
  resolver.referenceWitnesses = recorder;

  const refs = Array.from({ length: refCount }, (_, i) => ({ ...goCall, line: goCall.line + i }));
  const first = await resolver.resolveAndPersistListYielding(refs.slice(0, 1));
  const firstScans = scans;
  const rest = await resolver.resolveAndPersistListYielding(refs.slice(1));
  expect([...first.resolved, ...rest.resolved]).toEqual([]);
  expect([...first.unresolved, ...rest.unresolved].map(({ line }) => line)).toEqual(refs.map(({ line }) => line));
  expect(database.getDb().prepare(`
    SELECT json_extract(w.key, '$[5]') AS line
    FROM reference_witness w, json_each(w.probes) p
    WHERE json_extract(p.value, '$[0]') = ? ORDER BY line
  `).all(JSON.stringify(['getFileLines', [goCall.filePath]]))).toEqual(refs.map(({ line }) => ({ line })));
  expect([firstScans, scans], 'full binding scans after 1 and 8 observed calls').toEqual([1, 1]);
});

it.each(['new frozen snapshot', 'same mutable array'])('reads changed bindings from a %s', (kind) => {
  let lines = ['package sample', 'func caller(v any, existing error) {', '\tfmt := existing', '\tfmt.Error()', '}'];
  const context = resolver.getResolutionContext();
  context.getFileLines = () => lines;
  if (kind === 'new frozen snapshot') freezeResolutionFileLines(lines);
  const call = { ...goCall, referenceName: 'fmt.Error' };
  const capture = () => recorder.capture(call, undefined, context, () => undefined, (observed) => ({
    result: null,
    nameTail: isGoAssertedLocal('fmt', call, observed) ? 'asserted' : 'unasserted',
  })).nameTail;

  expect(capture()).toBe('unasserted');
  if (kind === 'new frozen snapshot') lines = [...lines];
  lines[2] = '\tfmt := v.(error)';
  if (kind === 'new frozen snapshot') freezeResolutionFileLines(lines);
  expect(capture()).toBe('asserted');
});
