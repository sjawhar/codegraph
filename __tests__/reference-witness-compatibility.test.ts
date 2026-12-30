import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { isInModuleBlock } from '../src/resolution/ambient-modules';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { isGoLocallyBound } from '../src/resolution/name-matcher';
import type { UnresolvedRef } from '../src/resolution/types';
import { attachImmutableBase } from '../src/shared/attachment';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const ref: UnresolvedRef = { fromNodeId: 'caller', referenceName: 'target', referenceKind: 'calls',
  filePath: 'caller.ts', language: 'typescript', line: 1, column: 0 };
let root: string;
let base: SqliteDatabase;
let stage: SqliteDatabase;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-compatibility-'));
  base = createDatabase(path.join(root, 'base.db')).db;
  stage = createDatabase(path.join(root, 'stage.db')).db;
});

afterEach(() => {
  base.close();
  stage.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function captureKnownName(): void {
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  recorder.capture(ref, undefined, context, () => undefined, () => {
    recorder.observe('knownName', ['target'], false);
    return { result: null };
  });
  recorder.flush();
}

it('does not admit a witness captured under a different effective name ceiling', () => {
  captureKnownName();
  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(ref, undefined, () => false)).toEqual({ result: null, nameTail: undefined });
  expect(new ReferenceWitnesses(stage, 'reuse', 1).reuse(ref, undefined, () => false)).toBeUndefined();
});

it('runs exact work instead of throwing when a stored observation cannot be decoded', () => {
  captureKnownName();
  base.exec("UPDATE reference_witness SET probes = 'not a JSON witness'");
  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(ref, undefined, () => false)).toBeUndefined();
});

it('digests a file-lines snapshot once and digests the next snapshot after source changes', () => {
  const source = path.join(root, ref.filePath);
  fs.writeFileSync(source, 'target();\n');
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const resolver = new ReferenceResolver(root, new QueryBuilder(base));
  resolver.referenceWitnesses = recorder;
  const useLines = (at: UnresolvedRef, expected: string) => recorder.capture(at, undefined, resolver.getResolutionContext(), () => undefined, (context) => {
    const lines = context.getFileLines?.(at.filePath);
    expect(lines?.[0]).toBe(expected);
    return { result: null };
  });
  useLines(ref, 'target();');
  useLines({ ...ref, column: 2 }, 'target();');
  expect(recorder.stats.lineInputsDigested).toBe(1);
  fs.writeFileSync(source, 'target(1);\n');
  resolver.clearCaches();
  useLines({ ...ref, column: 4 }, 'target(1);');
  expect(recorder.stats.lineInputsDigested).toBe(2);
});

it('scans ambient declarations once while preserving each occurrence’s dependencies', () => {
  const declaration = 'types.d.ts';
  fs.writeFileSync(path.join(root, declaration), `declare module 'example' {\n  export const item: number;\n}\n`);
  const recorder = new ReferenceWitnesses(base, 'capture');
  const dependencies = new ResolutionDependencyCapture(base);
  const resolver = new ReferenceResolver(root, new QueryBuilder(base));
  const context = resolver.getResolutionContext();
  let scans = 0;
  context.getAllFiles = () => {
    scans++;
    return [declaration, ref.filePath];
  };
  const observed = observeResolutionContext(context, dependencies);
  for (const producer of [1, 2]) {
    dependencies.begin(producer, ref.fromNodeId);
    recorder.capture({ ...ref, column: producer }, undefined, observed, () => undefined, (view) => {
      expect(isInModuleBlock(declaration, 2, 4, 'example', view)).toBe(true);
      return { result: null };
    });
    dependencies.end(true);
  }
  recorder.flush();
  dependencies.flush();

  expect(base.prepare(`SELECT producer, kind, key, empty FROM resolution_dependency_posting
    WHERE kind IN ('source-order', 'source') ORDER BY producer, kind`).all()).toEqual([
    { producer: 1, kind: 'source', key: declaration, empty: 0 },
    { producer: 1, kind: 'source-order', key: '', empty: 0 },
    { producer: 2, kind: 'source', key: declaration, empty: 0 },
    { producer: 2, kind: 'source-order', key: '', empty: 0 },
  ]);
  expect(base.prepare('SELECT count(*) AS n FROM reference_witness').get()?.n).toBe(0);
  expect(scans).toBe(1);

  fs.writeFileSync(path.join(root, declaration), 'declare global {}\n');
  resolver.clearCaches();
  const afterEdit = observeResolutionContext(context, dependencies);
  recorder.capture({ ...ref, column: 3 }, undefined, afterEdit, () => undefined, (view) => {
    expect(isInModuleBlock(declaration, 2, 4, 'example', view)).toBe(false);
    return { result: null };
  });
  expect(scans).toBe(2);
});

it('reuses a Go scope scan but records the exact line input for every witness', () => {
  const goRef: UnresolvedRef = { ...ref, language: 'go', filePath: 'caller.go', line: 2, column: 30, referenceName: 'item' };
  const second = { ...goRef, column: 31 };
  const lines = ['package sample', 'func caller(item *Item) { _ = item }'];
  const changed = ['package sample', 'func caller(other *Item) { _ = item }'];
  Object.freeze(changed);
  let scans = 0;
  Object.defineProperty(lines, 'join', {
    value(separator: string) {
      scans++;
      return Array.prototype.join.call(lines, separator);
    },
  });
  Object.freeze(lines);
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  context.getFileLines = () => lines;
  for (const at of [goRef, second]) {
    const result = recorder.capture(at, undefined, context, () => undefined, (observed) => {
      recorder.observe('knownName', [at.referenceName], true);
      return { result: null, nameTail: isGoLocallyBound(at, observed) ? 'local' : 'unbound' };
    });
    expect(result.nameTail).toBe('local');
  }
  recorder.flush();
  expect(scans, 'the second witnessed lookup must not scan the same source array').toBe(1);
  expect(base.prepare('SELECT COUNT(*) AS n FROM reference_witness WHERE probes LIKE ?').get('%getFileLines%')?.n).toBe(2);

  const mutantPath = path.join(root, 'mutant.db');
  base.prepare('VACUUM main INTO ?').run(mutantPath);
  const mutant = createDatabase(mutantPath).db;
  try {
    const removed = mutant.prepare(`UPDATE reference_witness SET probes = (
      SELECT json_group_array(json(value)) FROM json_each(probes) WHERE json_extract(value, '$[0]') NOT LIKE '%getFileLines%'
    ) WHERE json_extract(key, '$[6]') = ?`).run(second.column);
    expect(removed.changes).toBe(1);
  } finally { mutant.close(); }
  base.close();

  attachImmutableBase(stage, path.join(root, 'base.db'));
  const read = (snapshot: string[]) => (method: string) => method === 'getFileLines' ? snapshot : true;
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(lines))?.nameTail).toBe('local');
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(changed))).toBeUndefined();
  expect(isGoLocallyBound(second, { ...context, getFileLines: () => changed })).toBe(false);
  stage.exec('DETACH DATABASE base');
  attachImmutableBase(stage, mutantPath);
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(changed))?.nameTail).toBe('local');
});
