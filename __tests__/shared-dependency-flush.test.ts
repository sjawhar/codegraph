/**
 * A base build writes every dependency posting of every witnessed reference
 * when a batch flushes: millions on this repository's own tree. Each posting
 * was one INSERT statement run, in the order the references read them, so
 * consecutive rows landed far apart in the table's (kind, key, producer)
 * B-tree. A CPU profile put 9% of the build in those statement runs. A flush
 * hands its postings to SQLite in key order, many rows to a statement, and
 * the table it leaves is the same, including where a deferred occurrence or
 * an unowned input read marks a posting empty.
 */
import { expect, it } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const PRODUCERS = 40;
const KINDS = ['source', 'name', 'graph-file', 'node'];

type Row = { kind: string; key: string; producer: number; empty: number };

/** Postings rows in key order. */
function rows(db: ReturnType<typeof createDatabase>['db']): Row[] {
  return db.prepare(`SELECT kind, key, producer, empty FROM resolution_dependency_posting
    ORDER BY kind COLLATE BINARY, key COLLATE BINARY, producer`).all() as Row[];
}

it('writes a flush in key order with many postings to a statement, and the same table', () => {
  const { db } = createDatabase(':memory:');
  try {
    const capture = new ResolutionDependencyCapture(db);
    const expected = new Map<string, Row>();
    const expect_ = (kind: string, key: string, producer: number, empty: boolean, extend: boolean) => {
      const at = `${kind}\0${key}\0${producer}`;
      const seen = expected.get(at);
      if (seen) {
        if (!extend) throw new Error(`a plain write repeats ${at}`);
        if (empty) seen.empty = 1;
      } else {
        expected.set(at, { kind, key, producer, empty: Number(empty) });
      }
    };
    // Plain occurrences, read in an order unlike the table's.
    for (let producer = PRODUCERS; producer >= 1; producer--) {
      capture.begin(producer, `node:${producer}`);
      expect_('node', `node:${producer}`, producer, false, false);
      for (let i = 0; i < 12; i++) {
        const kind = KINDS[(producer + i) % KINDS.length]!;
        const key = `key-${(producer * 7 + i * 13) % 31}`;
        const empty = (producer + i) % 5 === 0;
        capture.read(kind, key, empty);
        if (!(kind === 'node' && key === `node:${producer}`)) expect_(kind, key, producer, empty, false);
      }
      capture.end(true);
    }
    // A deferred occurrence of producer 3 extends its postings: a repeated key turns empty only when this read is empty.
    capture.begin(3, 'node:3', true);
    capture.read('source', 'key-21', true);
    capture.read('name', 'key-28', false);
    capture.read('graph-file', 'deferred-only', true);
    capture.end(true);
    for (const [kind, key, empty] of [['node', 'node:3', false], ['source', 'key-21', true], ['name', 'key-28', false],
      ['graph-file', 'deferred-only', true]] as const) expect_(kind, key, 3, empty, true);
    // A read made outside any producer is posted as producer 0.
    capture.unownedInputReads(() => {
      capture.begin(5, 'node:5', true);
      capture.readInputOperation({ op: 'kind', path: 'package.json', profile: 'detection' });
      capture.end(false);
    });
    const prepare = db.prepare.bind(db);
    const runs: unknown[][] = [];
    const extending: boolean[] = [];
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!/INSERT INTO main\.resolution_dependency_posting/.test(sql)) return statement;
      const run = statement.run.bind(statement);
      statement.run = (...params: unknown[]) => {
        runs.push(params);
        extending.push(/ON CONFLICT/.test(sql));
        return run(...params);
      };
      return statement;
    };
    capture.flush();
    db.prepare = prepare;
    const written = rows(db);
    const unowned = written.filter(row => row.producer === 0);
    expect(unowned).toHaveLength(1);
    expect(unowned[0]).toMatchObject({ kind: 'input-operation', empty: 0 });
    expect_(unowned[0]!.kind, unowned[0]!.key, 0, false, true);
    expect(written).toEqual([...expected.values()].sort((a, b) =>
      a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : a.producer - b.producer));
    // Every row handed over: each statement's parameters are (kind, key, producer, empty) repeated.
    const handed = runs.flatMap(params => Array.from({ length: params.length / 4 }, (_, i) => params.slice(4 * i, 4 * i + 3)));
    // The deferred occurrence's own node posting repeats one already written.
    expect(new Set(handed.map(row => row.join('\0'))).size).toBe(written.length);
    // Each run of plain or extending writes goes in statements of 64 rows, then
    // the rest in falling powers of two: 64, 64, 16, 2, 1 for 147 rows.
    const groups: number[][] = [];
    runs.forEach((params, i) => {
      if (i === 0 || extending[i] !== extending[i - 1]) groups.push([]);
      groups.at(-1)!.push(params.length / 4);
    });
    // At 5bb52cd8: one statement run per posting (525 runs for 525 postings here).
    expect(handed.length).toBeGreaterThan(400);
    expect(runs.length).toBeLessThanOrEqual(Math.ceil(handed.length / 64) + 6 * groups.length);
    // At 5bb52cd8: in reading order, so many neighbours are out of key order.
    const outOfOrder = handed.slice(1).filter(([kind, key, producer], i) => {
      const [k, y, p] = handed[i]!;
      return k! > kind! || (k === kind && (y! > key! || (y === key && Number(p) > Number(producer))));
    });
    expect(outOfOrder).toHaveLength(0);
    for (const sizes of groups) {
      const total = sizes.reduce((sum, size) => sum + size, 0);
      const want: number[] = Array(Math.floor(total / 64)).fill(64);
      for (let rows = 32; rows >= 1; rows /= 2) if (total % 64 & rows) want.push(rows);
      expect(sizes).toEqual(want);
    }
  } finally {
    db.close();
  }
});
