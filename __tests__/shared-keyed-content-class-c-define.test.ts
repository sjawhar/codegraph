import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { cDefinedNames, contentClass, contentClassesOfBytes } from '../src/resolution/content-classes';
import {
  BASE_CONTENT_CLASS_MEMBERS, BASE_CONTENT_CLASSES, BASE_MEMBER_LOOKUP, sealBaseContentClasses, stageReplayContentClasses,
} from '../src/shared/content-class-stage';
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

/** The rows a keyed sync's stage holds beside the base: the prior overlay's files and masks, this sync's touched files. */
interface StageLayout {
  /** Files the prior overlay indexed again since the base (`prior_overlay.files`). */
  replaced: readonly string[];
  /** Files the prior overlay removed since the base (`prior_overlay.mask_path`). */
  removed: readonly string[];
  /** Files this sync touched (`temp.dependency_touched_file`), each indexed now (`main.files`). */
  touched: readonly string[];
}
const NO_CHANGES: StageLayout = { replaced: [], removed: [], touched: [] };

/**
 * A keyed sync's stage (stageReplayContentClasses) as the patch runs it: `base` and `prior_overlay`
 * attached and `temp.dependency_touched_file` made, holding `layout`'s rows. `members` names each base
 * file and its classes.
 */
function withStage<T>(members: Map<string, readonly string[]>, use: (db: SqliteDatabase) => T, layout = NO_CHANGES): T {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-define-stage-'));
  try {
    const base = path.join(directory, 'base.db');
    const prior = path.join(directory, 'prior.db');
    const write = createDatabase(base).db;
    try {
      write.exec('CREATE TABLE files (path TEXT PRIMARY KEY); CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT)');
      const insert = write.prepare('INSERT INTO files VALUES (?)');
      for (const name of members.keys()) insert.run(name);
      const cover = sealBaseContentClasses(write, name => members.get(name) ?? []);
      write.prepare('INSERT INTO project_metadata VALUES (?, ?)').run(BASE_CONTENT_CLASSES, cover);
      write.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { write.close(); }
    const overlay = createDatabase(prior).db;
    try {
      overlay.exec('CREATE TABLE files (path TEXT PRIMARY KEY); CREATE TABLE mask_path (path TEXT PRIMARY KEY) WITHOUT ROWID');
      for (const file of layout.replaced) overlay.prepare('INSERT INTO files VALUES (?)').run(file);
      for (const file of layout.removed) overlay.prepare('INSERT INTO mask_path VALUES (?)').run(file);
      overlay.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { overlay.close(); }
    const db = createDatabase(path.join(directory, 'stage.db')).db;
    try {
      db.exec('CREATE TABLE files (path TEXT PRIMARY KEY)');
      db.prepare('ATTACH DATABASE ? AS base').run(base);
      db.prepare('ATTACH DATABASE ? AS prior_overlay').run(prior);
      db.exec('CREATE TEMP TABLE dependency_touched_file (path TEXT PRIMARY KEY) WITHOUT ROWID');
      for (const file of layout.touched) {
        db.prepare('INSERT INTO temp.dependency_touched_file VALUES (?)').run(file);
        db.prepare('INSERT INTO main.files VALUES (?)').run(file);
      }
      for (const schema of ['main', 'base', 'prior_overlay']) db.exec(`PRAGMA ${schema}.mmap_size = 0`);
      return use(db);
    } finally { db.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// A keyed sync's layout for the byte test: since the base, the prior overlay indexed 64 files again and
// removed 16, and this sync touches 4. One base member of c-define:USE_X is in each table, and the stage
// reads each of the three to leave it out, so every probe of the statement meets rows.
const numbered = (count: number, name: (k: number) => string) => Array.from({ length: count }, (_, k) => name(k));
const KEYED_LAYOUT: StageLayout = {
  replaced: ['zz/replaced.h', ...numbered(64, k => `ov/r${k}.c`)],
  removed: ['zz/removed.h', ...numbered(16, k => `ov/d${k}.c`)],
  touched: ['zz/touched.h', ...numbered(4, k => `src/t${k}.c`)],
};

/**
 * The bytes a keyed sync's stage reads for the members of c-define:USE_X, over a base whose member table
 * holds `size` pad files that define 64 names each and zz/flags.h, which defines USE_X, beside the rows of
 * KEYED_LAYOUT. The lookup runs on a new connection (no page cached but the schema's and the stage's
 * metadata row). `scan`: the control, the statement the stage prepares on the member table made a scan of it.
 */
function stagedLookupBytes(size: number, scan = false): number {
  const definesUseX = Buffer.from('#define USE_X 1\n');
  const members = new Map<string, readonly string[]>([['zz/flags.h', contentClassesOfBytes('zz/flags.h', definesUseX)]]);
  // Each file the layout names was in the base; its three zz/ headers defined USE_X there.
  for (const file of [...KEYED_LAYOUT.replaced, ...KEYED_LAYOUT.removed, ...KEYED_LAYOUT.touched]) {
    members.set(file, file.startsWith('zz/') ? contentClassesOfBytes(file, definesUseX) : []);
  }
  for (let k = 0; k < size; k++) {
    const name = `pad/p${k}.h`;
    members.set(name, contentClassesOfBytes(name, Buffer.from(Array.from({ length: 64 }, (_, n) => `#define PAD_${k}_${n} 1\n`).join(''))));
  }
  // The stage's answer: the base members no table names, and no changed file, which is in no class now.
  const changed = new Set([...KEYED_LAYOUT.replaced, ...KEYED_LAYOUT.removed, ...KEYED_LAYOUT.touched]);
  const expected = [...members].filter(([file, ids]) => ids.includes('c-define:USE_X') && !changed.has(file)).map(([file]) => file);
  return withStage(members, db => {
    if (scan) {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation(sql => prepare(sql.includes(BASE_CONTENT_CLASS_MEMBERS)
        ? sql.replace(/\bclass = \?/, "class || '' = ?") : sql));
    }
    const stage = stageReplayContentClasses(db, () => []);
    expect(stage, 'the stage reads the base rows').toBeDefined();
    let rows: readonly string[] | undefined;
    const bytes = bytesRead(() => { rows = stage!.members('c-define:USE_X'); });
    expect(expected, 'the base member no table names').toEqual(['zz/flags.h']);
    expect(rows, `members of c-define:USE_X at ${size} files`).toEqual(expected);
    return bytes;
  }, KEYED_LAYOUT);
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
  // Measured through the stage a keyed sync runs, so the statement measured is the product's.
  test.runIf(process.platform === 'linux')("one name's lookup reads the same bytes at 4, 16 and 64 files", () => {
    const sizes = [4, 16, 64];
    const lookup = sizes.map(size => stagedLookupBytes(size));
    // Control: the stage's statement made a scan of the member table reads more at each size.
    const scan = sizes.map(size => stagedLookupBytes(size, true));
    console.log(JSON.stringify({ check: 'c-define-lookup-bytes', sizes, lookup, scan }));
    expect(scan[0]!, 'the instrument counts the bytes SQLite reads').toBeGreaterThan(0);
    expect(scan[1]! > scan[0]! && scan[2]! > scan[1]!, `control: a scan reads more at each size ${JSON.stringify(scan)}`).toBe(true);
    expect(lookup[0]!, 'the lookup reads a page').toBeGreaterThan(0);
    expect(lookup, `bytes one lookup reads at ${JSON.stringify(sizes)} files`).toEqual([lookup[0], lookup[0], lookup[0]]);
  });

  test('the statement the plan test reads is the one the stage prepares on the member table', () => {
    const prepared = withStage(new Map([['zz/flags.h', ['c-define:USE_X']]]), db => {
      const seen: string[] = [];
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation(sql => { seen.push(sql); return prepare(sql); });
      expect(stageReplayContentClasses(db, () => [])?.members('c-define:USE_X')).toEqual(['zz/flags.h']);
      return seen.filter(sql => sql.includes(BASE_CONTENT_CLASS_MEMBERS));
    });
    expect(prepared, 'statements the stage prepared on the member table').toEqual([BASE_MEMBER_LOOKUP]);
  });

  test("one name's members are read with a point lookup on the base table's primary key", () => {
    const files = Array.from({ length: 64 }, (_, k) => `src/f${k}.h`);
    withStage(new Map(files.map(file => [file, [`c-define:NAME_${path.basename(file, '.h')}`, 'c-define:SHARED']])), db => {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${BASE_MEMBER_LOOKUP}`).all('c-define:NAME_f3') as Array<{ detail: string }>)
        .map(row => row.detail);
      const evidence = `plan: ${JSON.stringify(plan)}`;
      expect(plan.some(detail => /^SEARCH .*PRIMARY KEY \(class=\?\)/.test(detail)), evidence).toBe(true);
      expect(plan.filter(detail => /^SCAN\b|TEMP B-TREE/.test(detail)), evidence).toEqual([]);
      expect((db.prepare(BASE_MEMBER_LOOKUP).all('c-define:NAME_f3') as Array<{ path: string }>).map(row => row.path)).toEqual(['src/f3.h']);
      expect((db.prepare(BASE_MEMBER_LOOKUP).all('c-define:SHARED') as Array<{ path: string }>).length).toBe(64);
    });
  });
});
