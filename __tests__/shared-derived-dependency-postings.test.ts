import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import {
  DEPENDENCY_POSTINGS, DERIVED_LOOKUP_POSTING_KIND, ResolutionDependencyCapture,
  deleteDerivedReadsByPartition, dependencyReceipt, replaceDerivedReadsByPartition,
  seekDerivedReadsByLookup, seekDerivedReadsByPartition, writeDerivedReads, type DerivedRead,
} from '../src/shared/resolution-dependencies';

const checkout: DerivedRead = {
  boundary: 'final', pass: 'events', lookupKind: 'channel', lookupKey: 'invoice.settled',
  partition: 'checkout.ts', empty: true,
};

let db: SqliteDatabase;
let capture: ResolutionDependencyCapture;

beforeEach(() => {
  db = createDatabase(':memory:').db;
  capture = new ResolutionDependencyCapture(db);
});

afterEach(() => db.close());

function byLookup(read: DerivedRead, schema: 'main' | 'base' | 'prior_overlay' = 'main'): DerivedRead[] {
  return [...seekDerivedReadsByLookup(db, schema, read.boundary, read.pass, read.lookupKind, read.lookupKey)];
}

function byPartition(read: DerivedRead, schema: 'main' | 'base' | 'prior_overlay' = 'main'): DerivedRead[] {
  return [...seekDerivedReadsByPartition(db, schema, read.boundary, read.pass, read.partition)];
}

test('enumerates every member of the exact lookup and every lookup of the exact partition', () => {
  const billing = { ...checkout, partition: 'billing.ts', empty: false };
  const pending = { ...checkout, lookupKey: 'invoice.pending' };
  writeDerivedReads(db, [
    checkout, billing, pending,
    { ...checkout, boundary: 'finalize' },
    { ...checkout, pass: 'events-extra' },
    { ...checkout, lookupKind: 'channel-extra' },
    { ...checkout, lookupKey: 'invoice.settled.extra' },
    { ...checkout, partition: 'checkout.ts.extra' },
  ]);

  const readers = byLookup(checkout);
  expect(readers).toHaveLength(3);
  expect(readers).toEqual(expect.arrayContaining([
    checkout, billing, { ...checkout, partition: 'checkout.ts.extra' },
  ]));
  const reads = byPartition(checkout);
  expect(reads).toHaveLength(4);
  expect(reads).toEqual(expect.arrayContaining([
    checkout, pending,
    { ...checkout, lookupKind: 'channel-extra' },
    { ...checkout, lookupKey: 'invoice.settled.extra' },
  ]));
  expect(byLookup({ ...checkout, lookupKey: 'invoice' })).toEqual([]);
  expect(byPartition({ ...checkout, partition: 'checkout' })).toEqual([]);
});

test('preserves empty fields and Unicode code units through both access paths', () => {
  const empty = { boundary: '', pass: '', lookupKind: '', lookupKey: '', partition: '', empty: true };
  const unusual = { ...empty, pass: "\0:1_'%", lookupKind: '事件', lookupKey: '😀\uD800', partition: 'x\uDC00\0' };
  const replacement = { ...unusual, lookupKey: '😀\uFFFD', partition: 'x\uFFFD\0' };
  const left = { ...empty, boundary: 'a\0b', pass: 'c' };
  const right = { ...empty, boundary: 'a', pass: 'b\0c' };
  writeDerivedReads(db, [empty, unusual, replacement, left, right]);

  for (const read of [empty, unusual, replacement, left, right]) {
    expect(byLookup(read)).toEqual([read]);
    expect(byPartition(read)).toEqual([read]);
  }
});

test('seeks main, base and the prior overlay independently', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-derived-postings-'));
  try {
    for (const schema of ['base', 'prior_overlay'] as const) {
      const read = { ...checkout, partition: `${schema}.ts` };
      const filename = path.join(root, `${schema}.db`);
      const attached = createDatabase(filename).db;
      try {
        const attachedCapture = new ResolutionDependencyCapture(attached);
        writeDerivedReads(attached, [read]);
        attachedCapture.seal();
      } finally {
        attached.close();
      }
      db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(filename);
      expect(byLookup(checkout, schema)).toEqual([read]);
      expect(byPartition(read, schema)).toEqual([read]);
      expect(byPartition(checkout, schema)).toEqual([]);
    }
    writeDerivedReads(db, [checkout]);
    deleteDerivedReadsByPartition(db, checkout.boundary, checkout.pass, checkout.partition);
    expect(byLookup(checkout)).toEqual([]);
    expect(byLookup(checkout, 'base')).toEqual([{ ...checkout, partition: 'base.ts' }]);
    expect(byLookup(checkout, 'prior_overlay')).toEqual([{ ...checkout, partition: 'prior_overlay.ts' }]);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('merges duplicate misses and replaces or removes both directions of only the specified partition', () => {
  const hit = { ...checkout, empty: false };
  const pending = { ...checkout, lookupKey: 'invoice.pending' };
  const neighbor = { ...checkout, partition: 'checkout.ts.extra' };
  writeDerivedReads(db, [hit, checkout, hit, neighbor]);
  writeDerivedReads(db, [hit]);
  expect(byPartition(checkout)).toEqual([checkout]);
  expect(byLookup(checkout)).toEqual(expect.arrayContaining([checkout, neighbor]));

  replaceDerivedReadsByPartition(db, hit.boundary, hit.pass, hit.partition, [hit, pending]);
  expect(byPartition(hit)).toHaveLength(2);
  expect(byLookup(hit)).toEqual(expect.arrayContaining([hit, neighbor]));
  expect(byLookup(pending)).toEqual([pending]);
  expect(() => replaceDerivedReadsByPartition(db, hit.boundary, hit.pass, hit.partition, [hit, neighbor])).toThrow();
  expect(byLookup(pending)).toEqual([pending]);

  deleteDerivedReadsByPartition(db, hit.boundary, hit.pass, hit.partition);
  expect(byPartition(hit)).toEqual([]);
  expect(byLookup(hit)).toEqual([neighbor]);
  expect(byLookup(pending)).toEqual([]);
});

test('rolls back the entire batch when its last posting insert fails inside a transaction', () => {
  const pending = { ...checkout, lookupKey: 'invoice.pending' };
  db.exec(`CREATE TEMP TRIGGER fail_last_derived_insert BEFORE INSERT ON main.${DEPENDENCY_POSTINGS}
    WHEN NEW.producer = 0 AND (SELECT count(*) FROM ${DEPENDENCY_POSTINGS} WHERE producer = 0) = 3
    BEGIN SELECT RAISE(ABORT, 'last derived insert'); END;`);
  db.transaction(() => {
    expect(() => writeDerivedReads(db, [checkout, pending])).toThrow('last derived insert');
  })();
  expect(byLookup(checkout)).toEqual([]);
  expect(byLookup(pending)).toEqual([]);
  expect(byPartition(checkout)).toEqual([]);
});

test('restores both directions when the second delete fails inside a transaction', () => {
  writeDerivedReads(db, [checkout]);
  db.exec(`CREATE TEMP TRIGGER fail_second_derived_delete BEFORE DELETE ON main.${DEPENDENCY_POSTINGS}
    WHEN OLD.producer = 0 AND (SELECT count(*) FROM ${DEPENDENCY_POSTINGS} WHERE producer = 0) < 2
    BEGIN SELECT RAISE(ABORT, 'second derived delete'); END;`);
  db.transaction(() => {
    expect(() => deleteDerivedReadsByPartition(db, checkout.boundary, checkout.pass, checkout.partition))
      .toThrow('second derived delete');
  })();
  expect(byLookup(checkout)).toEqual([checkout]);
  expect(byPartition(checkout)).toEqual([checkout]);
});

test('refuses sealed mutations and lets existing integrity triggers detect an altered posting', () => {
  writeDerivedReads(db, [checkout]);
  capture.seal();
  expect(() => writeDerivedReads(db, [{ ...checkout, lookupKey: 'new' }])).toThrow('sealed');
  expect(() => deleteDerivedReadsByPartition(db, checkout.boundary, checkout.pass, checkout.partition)).toThrow('sealed');
  expect(byLookup(checkout)).toEqual([checkout]);
  expect(dependencyReceipt(db, 'main')).toBe('sealed');

  expect(() => db.transaction(() => {
    db.exec('DELETE FROM main.resolution_dependency_seal');
    const hit = { ...checkout, empty: false };
    replaceDerivedReadsByPartition(db, hit.boundary, hit.pass, hit.partition, [hit]);
    expect(byLookup(hit)).toEqual([hit]);
    throw new Error('cancel publication');
  })()).toThrow('cancel publication');
  expect(byLookup(checkout)).toEqual([checkout]);
  expect(dependencyReceipt(db, 'main')).toBe('sealed');

  db.prepare(`DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0`).run(DERIVED_LOOKUP_POSTING_KIND);
  expect(dependencyReceipt(db, 'main')).toBe('damaged');
});

test('an empty published partition masks its old membership without removing its neighbors', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-derived-mask-'));
  const neighbor = { ...checkout, partition: 'billing.ts' };
  try {
    const base = createDatabase(path.join(root, 'base.db')).db;
    const prior = createDatabase(path.join(root, 'prior.db')).db;
    try {
      const sealBase = new ResolutionDependencyCapture(base);
      writeDerivedReads(base, [checkout, neighbor]);
      sealBase.seal();
      const sealPrior = new ResolutionDependencyCapture(prior);
      const replacement = { ...checkout, lookupKey: 'invoice.withdrawn', empty: false };
      publishDerivedPartitions(prior, [{ ...checkout, reads: [replacement] }]);
      publishDerivedPartitions(prior, [{ ...checkout, reads: [] }]);
      sealPrior.seal();
    } finally {
      prior.close();
      base.close();
    }
    db.prepare('ATTACH DATABASE ? AS base').run(path.join(root, 'base.db'));
    db.prepare('ATTACH DATABASE ? AS prior_overlay').run(path.join(root, 'prior.db'));
    const effective = priorDerivedReads(db);
    const { boundary, pass, lookupKind, lookupKey, partition } = checkout;
    expect([...effective.byLookup(boundary, pass, lookupKind, lookupKey)]).toEqual([neighbor]);
    expect([...effective.byPartition(boundary, pass, partition)]).toEqual([]);
    expect(byPartition(checkout, 'base')).toEqual([checkout]);
    db.exec('DELETE FROM prior_overlay.derived_dependency_replaced_partition');
    expect(dependencyReceipt(db, 'prior_overlay')).toBe('damaged');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
