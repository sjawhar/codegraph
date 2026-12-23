import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import type { UnresolvedRef } from '../src/resolution/types';
import { attachImmutableBase } from '../src/shared/attachment';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';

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
