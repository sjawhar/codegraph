import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { cDefinedNames, contentClass, contentClassesOfBytes } from '../src/resolution/content-classes';
import { BASE_MEMBER_LOOKUP, sealBaseContentClasses } from '../src/shared/content-class-stage';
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

  test("one name's members are read with a point lookup on the base table's primary key", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-define-lookup-'));
    try {
      const { db } = createDatabase(path.join(directory, 'base.db'));
      try {
        db.exec('CREATE TABLE files (path TEXT PRIMARY KEY)');
        const files = Array.from({ length: 64 }, (_, k) => `src/f${k}.h`);
        const insert = db.prepare('INSERT INTO files VALUES (?)');
        for (const file of files) insert.run(file);
        sealBaseContentClasses(db, file => [`c-define:NAME_${file.slice(5, -2)}`, 'c-define:SHARED']);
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
