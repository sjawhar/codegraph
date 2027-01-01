import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { cDefinedNames, contentClass, contentClassesOfBytes } from '../src/resolution/content-classes';
import { BASE_CONTENT_CLASS_MEMBERS, BASE_MEMBER_LOOKUP, sealBaseContentClasses } from '../src/shared/content-class-stage';
import { describeContentClass } from './shared-keyed-content-class-fixture';

// c-feature-variants isDefinedIn (ruling 203, the c-define family): whether a
// C file of the component `#define`s a flag. src/v.h defines vinit inline
// only under `#ifdef USE_X`, and src/impl.c defines it for the build without
// the flag. While no file defines USE_X, each background reader's `vinit()`
// reaches impl.c's; once one does, the header's. Each reader asks whether
// USE_X is defined; src/pad.h defines other names, which no reader tests.
const reader = (k: number) => `#include "v.h"\nvoid c${k}(void) { vinit(); }\n`;
const readers = [0, 1, 2, 3].map(k => `src/c${k}.c`);
const pad = Array.from({ length: 8 }, (_, k) => `#define PAD_${k} 1\n`).join('');

const fixed = {
  'src/v.h': '#ifdef USE_X\nstatic inline void vinit(void) {}\n#else\nextern void vinit(void);\n#endif\n',
  'src/impl.c': 'void vinit(void) {}\n',
  'src/pad.h': pad,
  ...Object.fromEntries(readers.map((file, k) => [file, reader(k)])),
};

const common = {
  classId: 'c-define:USE_X',
  sites: ['cFilesOf', 'isDefinedIn'],
  disabledPasses: [],
  fixed,
  readers,
  plain: 'src/pad.h',
  member: 'zz/flags.h',
  matching: '#define USE_X 1\n',
  outside: 'zz/flags.txt',
} as const;

// A define changed: the member defines another name before and after.
describeContentClass({ ...common, language: 'C (define changed)', notMatching: '#define USE_Y 1\n' });

// A define added or removed: the member defines nothing.
describeContentClass({ ...common, language: 'C (define added or removed)', notMatching: '/* no flags */\n' });

/** Bytes this thread read (rchar) while `run` ran, less the read of the counter itself. */
function bytesRead(run: () => void): number {
  const read = () => fs.readFileSync('/proc/thread-self/io', 'utf8');
  const rchar = (text: string) => Number(/^rchar: (\d+)$/m.exec(text)![1]);
  const before = read();
  run();
  const after = read();
  return rchar(after) - rchar(before) - Buffer.byteLength(before);
}

/**
 * A base whose member table holds `size` pad files that define 64 names each,
 * and zz/flags.h, which defines USE_X; each query of `sql` for c-define:USE_X
 * then runs on a new connection (no page cached but the schema's).
 */
function lookupBytes(size: number, sql: string): number {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-define-bytes-'));
  try {
    const file = path.join(directory, 'base.db');
    const write = createDatabase(file).db;
    try {
      write.exec('CREATE TABLE files (path TEXT PRIMARY KEY)');
      const texts = new Map<string, string>([['zz/flags.h', '#define USE_X 1\n']]);
      for (let k = 0; k < size; k++) {
        texts.set(`pad/p${k}.h`, Array.from({ length: 64 }, (_, n) => `#define PAD_${k}_${n} 1\n`).join(''));
      }
      const insert = write.prepare('INSERT INTO files VALUES (?)');
      for (const name of texts.keys()) insert.run(name);
      sealBaseContentClasses(write, name => contentClassesOfBytes(name, Buffer.from(texts.get(name)!)));
      write.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { write.close(); }
    const db = createDatabase(file).db;
    try {
      db.exec('PRAGMA mmap_size = 0');
      const statement = db.prepare(sql);
      let rows: Array<{ path: string }> = [];
      const bytes = bytesRead(() => { rows = statement.all('c-define:USE_X') as Array<{ path: string }>; });
      expect(rows.map(row => row.path), `members of c-define:USE_X at ${size} files`).toEqual(['zz/flags.h']);
      return bytes;
    } finally { db.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

describe('the c-define family (ruling 203)', () => {
  test('one predicate decides "defines" for the family and the reader', () => {
    const text = '  # define USE_X(a) a\n#define USE_Y\n// #define USE_Z\n#undef USE_W\n';
    expect([...cDefinedNames(text)].sort()).toEqual(['USE_X', 'USE_Y']);
    const ids = contentClassesOfBytes('zz/flags.H', Buffer.from(text)).filter(id => id.startsWith('c-define:')).sort();
    expect(ids).toEqual([...cDefinedNames(text)].sort().map(name => `c-define:${name}`));
    expect(contentClassesOfBytes('zz/flags.txt', Buffer.from(text)), 'no class outside the C extensions').toEqual([]);
  });

  test('a reader cannot ask for the whole family as one class: a reader that needs every name keeps the scan', () => {
    expect(() => contentClass('c-define')).toThrow(/Unknown content class/);
    expect(contentClass('c-define:USE_X').id).toBe('c-define:USE_X');
  });

  // Ruling 203 item 2: one name's lookup reads only that name's entry, so the bytes it reads stay flat
  // while the family grows with the files (64 names per pad file: the table spans many pages at 4 files).
  test.runIf(process.platform === 'linux')("one name's lookup reads the same bytes at 4, 16 and 64 files", () => {
    const sizes = [4, 16, 64];
    const lookup = sizes.map(size => lookupBytes(size, BASE_MEMBER_LOOKUP));
    // Control: the same answer through a scan of the table reads more at each size.
    const scan = sizes.map(size => lookupBytes(size,
      `SELECT path FROM ${BASE_CONTENT_CLASS_MEMBERS} WHERE class || '' = ? ORDER BY path`));
    console.log(JSON.stringify({ check: 'c-define-lookup-bytes', sizes, lookup, scan }));
    expect(scan[0]!, 'the instrument counts the bytes SQLite reads').toBeGreaterThan(0);
    expect(scan[1]! > scan[0]! && scan[2]! > scan[1]!, `control: a scan reads more at each size ${JSON.stringify(scan)}`).toBe(true);
    expect(lookup[0]!, 'the lookup reads a page').toBeGreaterThan(0);
    expect(lookup, `bytes one lookup reads at ${JSON.stringify(sizes)} files`).toEqual([lookup[0], lookup[0], lookup[0]]);
  });

  test("one name's members are read with a point lookup on the base table's primary key", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-define-lookup-'));
    try {
      const { db } = createDatabase(path.join(directory, 'base.db'));
      try {
        db.exec('CREATE TABLE files (path TEXT PRIMARY KEY)');
        const files = Array.from({ length: 64 }, (_, k) => `src/f${k}.h`);
        const insert = db.prepare('INSERT INTO files VALUES (?)');
        for (const file of files) insert.run(file);
        sealBaseContentClasses(db, file => [`c-define:NAME_${path.basename(file, '.h')}`, 'c-define:SHARED']);
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${BASE_MEMBER_LOOKUP}`).all('c-define:NAME_f3') as Array<{ detail: string }>)
          .map(row => row.detail);
        expect(plan.some(detail => /^SEARCH .*PRIMARY KEY \(class=\?\)/.test(detail)), `plan: ${JSON.stringify(plan)}`).toBe(true);
        expect(plan.filter(detail => /^SCAN\b/.test(detail)), `plan: ${JSON.stringify(plan)}`).toEqual([]);
        expect((db.prepare(BASE_MEMBER_LOOKUP).all('c-define:NAME_f3') as Array<{ path: string }>).map(row => row.path)).toEqual(['src/f3.h']);
        expect((db.prepare(BASE_MEMBER_LOOKUP).all('c-define:SHARED') as Array<{ path: string }>).length).toBe(64);
      } finally { db.close(); }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});
