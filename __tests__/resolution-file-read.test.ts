import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { ReferenceResolver } from '../src/resolution';
import type { ResolutionContext } from '../src/resolution/types';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { cppNamespaceAliases, cppNamespaceAliasWalk } from '../src/resolution/cpp-namespaces';
import { cppTemplateArgumentEdges } from '../src/resolution/cpp-template-instantiations';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import type { Node } from '../src/types';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

describe('resolution file reads', () => {
  let root: string;
  let cg: CodeGraph;
  let resolver: ReferenceResolver;
  let context: ResolutionContext;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-resolution-read-'));
    cg = CodeGraph.initSync(root);
    resolver = new ReferenceResolver(root, cg.queries);
    context = resolver.getResolutionContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cg.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function sparseArchive(): string {
    const relative = 'node_modules/example/react_native_openharmony.har';
    const archive = path.join(root, relative);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const fd = fs.openSync(archive, 'w');
    try {
      fs.writeSync(fd, Buffer.from([0x1f, 0x8b]));
      fs.ftruncateSync(fd, 2 * MAX_SOURCE_FILE_SIZE_BYTES);
    } finally {
      fs.closeSync(fd);
    }
    return relative;
  }

  it('reads normal source files', () => {
    fs.writeFileSync(path.join(root, 'small.ts'), 'export const answer = 42;\n');
    expect(context.readFile('small.ts')).toBe('export const answer = 42;\n');
  });

  it('reads a file wider than the node cache whole once for repeated named reads', () => {
    const filePath = 'generated.ts';
    fs.writeFileSync(path.join(root, filePath), '');
    const nodes: Node[] = Array.from({ length: 65_537 }, (_, i) => ({
      id: `n${i}`, kind: 'constant', name: `n${i}`, qualifiedName: `n${i}`, filePath,
      language: 'typescript', startLine: i + 1, endLine: i + 1,
      startColumn: 0, endColumn: 10, updatedAt: 0,
    }));
    cg.queries.insertNodes(nodes);
    const wholeFile = vi.spyOn(cg.queries, 'getNodesByFile');
    for (let i = 0; i < 40; i++) {
      expect(context.getNodesInFileNamed!(filePath, `n${i}`).map(node => node.id)).toEqual([`n${i}`]);
    }
    expect(wholeFile).toHaveBeenCalledTimes(1);
    expect(context.getNodesInFile(filePath)).toHaveLength(nodes.length);
  });

  it('reuses the complete node array of a wide file for subsequent lookups', () => {
    const filePath = 'wide.ts';
    const width = 48_000;
    cg.queries.insertNodes(Array.from({ length: width }, (_, i): Node => ({
      id: `wide${i}`, kind: 'constant', name: `wide${i}`, qualifiedName: `wide${i}`, filePath,
      language: 'typescript', startLine: i + 1, endLine: i + 1,
      startColumn: 0, endColumn: 10, updatedAt: 0,
    })));
    const wholeFile = vi.spyOn(cg.queries, 'getNodesByFile');
    const first = context.getNodesInFile(filePath);
    expect(first).toHaveLength(width);
    expect(context.getNodesInFileNamed!(filePath, 'wide480')).toEqual([first[480]]);
    expect(context.getNodesInFile(filePath)).toBe(first);
    expect(wholeFile).toHaveBeenCalledTimes(1);
  });

  it('reads a file wider than the node cache once for repeated whole-file reads', () => {
    // The regression gate's codeigniter/routes case at 1.2 MB: one controller holds 37,008
    // methods and the 37,008 routes made from them, and every route in routes.php reads it whole
    // (getNodesInFile, and nodesNamedLower over its array). Reading it again for each route, and
    // building the name index again on each new array, is the square of the file.
    const filePath = 'application/controllers/Big.php';
    const methods = 37_008;
    cg.queries.insertNodes(Array.from({ length: methods }, (_, i): Node[] => [{
      id: `method${i}`, kind: 'method', name: `x${i}`, qualifiedName: `Big::x${i}`, filePath,
      language: 'php', startLine: i + 3, endLine: i + 3, startColumn: 0, endColumn: 10, updatedAt: 0,
    }, {
      id: `route${i}`, kind: 'route', name: `ANY /big/x${i}`, qualifiedName: `${filePath}::route:ANY:/big/x${i}`, filePath,
      language: 'php', startLine: i + 3, endLine: i + 3, startColumn: 0, endColumn: 0, updatedAt: 0,
    }]).flat());
    const wholeFile = vi.spyOn(cg.queries, 'getNodesByFile');
    const first = context.getNodesInFile(filePath);
    expect(first).toHaveLength(2 * methods);
    for (let i = 0; i < 40; i++) expect(context.getNodesInFile(filePath)).toBe(first);
    expect(wholeFile).toHaveBeenCalledTimes(1);
  });

  describe('files wider than the node cache, or than half of it', () => {
    // On a first index (no SQLite statistics), as in every test here but one: SQLite has run no
    // ANALYZE and plans each statement from its indexes' shapes alone. A statement it plans as a
    // search of `nodes` by file_path alone, or as a scan of the table, reads every row of the file:
    // a file-wide read. Each statement the queries run here is recorded and planned again (EXPLAIN
    // QUERY PLAN) with its own parameters.
    const FILE_WIDE_PLAN = /^(?:SCAN nodes\b.*|SEARCH nodes USING (?:COVERING )?INDEX \S+ \(file_path=\?\))$/;
    let runs: Array<{ sql: string; params: unknown[] }>;
    let plan: (sql: string, params: unknown[]) => string[];
    let statistics: () => number;

    beforeEach(() => {
      const db = (cg.queries as unknown as { db: SqliteDatabase }).db;
      const prepare = db.prepare.bind(db);
      runs = [];
      plan = (sql, params) => (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map(row => row.detail);
      vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        const statement = prepare(sql);
        for (const method of ['all', 'get', 'iterate'] as const) {
          const run = statement[method].bind(statement) as (...params: unknown[]) => never;
          statement[method] = (...params: unknown[]) => {
            runs.push({ sql, params });
            return run(...params);
          };
        }
        return statement;
      });
      statistics = () => prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get() === undefined
        ? 0 : (prepare("SELECT count(*) AS n FROM sqlite_stat1 WHERE tbl = 'nodes'").get() as { n: number }).n;
      // Drop every statement prepared before the spy: each is prepared again, and recorded, on its next use.
      cg.queries.rebind(db);
    });

    /** How many of the statements run since `from` read every row of a file. */
    function fileWideReads(from: number): number {
      expect(statistics(), 'SQLite statistics on nodes').toBe(0);
      return runs.slice(from).filter(({ sql, params }) =>
        /^\s*(?:SELECT|WITH)\b/i.test(sql) && plan(sql, params).some(detail => FILE_WIDE_PLAN.test(detail))).length;
    }

    const wideFile = (filePath: string, prefix: string, width = 65_537): Node[] => Array.from({ length: width }, (_, i): Node => ({
      id: `${prefix}${i}`, kind: 'constant', name: `${prefix}${i}`, qualifiedName: `${prefix}${i}`, filePath,
      language: 'typescript', startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 10, updatedAt: 0,
    }));
    const idsNamed = (filePath: string, name: string): string[] =>
      context.getNodesInFileNamed!(filePath, name).map(node => node.id);

    it('answers name lookups of a wide file without a file-wide read for each name', () => {
      cg.queries.insertNodes(wideFile('wide.ts', 'w'));
      const start = runs.length;
      for (let i = 0; i < 200; i++) expect(idsNamed('wide.ts', `w${i}`)).toEqual([`w${i}`]);
      // The instrument sees the reads the first lookups make (the file read whole, the first names).
      expect(fileWideReads(start), 'file-wide reads for the first 200 names').toBeGreaterThan(0);
      const more = runs.length;
      for (let i = 200; i < 400; i++) expect(idsNamed('wide.ts', `w${i}`)).toEqual([`w${i}`]);
      expect(fileWideReads(more), 'file-wide reads for 200 more names').toBe(0);
    });

    it('answers name lookups from a wide file already read whole', () => {
      cg.queries.insertNodes(wideFile('wide.ts', 'w'));
      const start = runs.length;
      const all = context.getNodesInFile('wide.ts');
      expect(fileWideReads(start), 'the whole-file read').toBe(1);
      const lookups = runs.length;
      for (let i = 0; i < 200; i++) expect(context.getNodesInFileNamed!('wide.ts', `w${i}`)).toEqual([all[i]]);
      expect(fileWideReads(lookups), 'file-wide reads for 200 names of a file already read whole').toBe(0);
      expect(context.getNodesInFile('wide.ts')).toBe(all);
    });

    it('reads each of two wide files whole once when they are read in turn', () => {
      cg.queries.insertNodes([...wideFile('a.ts', 'a'), ...wideFile('b.ts', 'b')]);
      const start = runs.length;
      const a = context.getNodesInFile('a.ts');
      const b = context.getNodesInFile('b.ts');
      expect(fileWideReads(start), 'the first turn').toBe(2);
      const turns = runs.length;
      for (let turn = 0; turn < 20; turn++) {
        expect(context.getNodesInFile('a.ts')).toHaveLength(a.length);
        expect(context.getNodesInFile('b.ts')).toHaveLength(b.length);
      }
      expect(fileWideReads(turns), 'file-wide reads over 20 more turns').toBe(0);
      expect(context.getNodesInFile('a.ts')).toBe(a);
      expect(context.getNodesInFile('b.ts')).toBe(b);
    });

    it('keeps a wide file asked by name and a wide file read whole, in turn', () => {
      // The regression gate's codeigniter/routes case at 3.9 MB: routes.php and its controller
      // are both wider than the node cache, and each route asks routes.php for a name and reads
      // the controller whole. Neither may push the other out.
      const routes = 'application/config/routes.php';
      const controller = 'application/controllers/Big.php';
      cg.queries.insertNodes([...wideFile(routes, 'r'), ...wideFile(controller, 'c')]);
      const round = (i: number): void => {
        expect(idsNamed(routes, `r${i}`)).toEqual([`r${i}`]);
        expect(context.getNodesInFile(controller)).toHaveLength(65_537);
      };
      const start = runs.length;
      for (let i = 0; i < 200; i++) round(i);
      expect(fileWideReads(start), 'file-wide reads for the first 200 routes').toBeGreaterThan(0);
      const more = runs.length;
      for (let i = 200; i < 400; i++) round(i);
      expect(fileWideReads(more), 'file-wide reads for 200 more routes').toBe(0);
    });

    // Files of 32,769 to 65,536 nodes each fit the node cache alone, not two together: read in
    // turn, each read pushed the other out, and the next read of it was the whole file again.
    it('reads each of two 40,000-node files whole once when they are read in turn', () => {
      cg.queries.insertNodes([...wideFile('a.ts', 'a', 40_000), ...wideFile('b.ts', 'b', 40_000)]);
      const a = context.getNodesInFile('a.ts');
      const b = context.getNodesInFile('b.ts');
      const turns = runs.length;
      for (let turn = 0; turn < 20; turn++) {
        expect(context.getNodesInFile('a.ts')).toHaveLength(40_000);
        expect(context.getNodesInFile('b.ts')).toHaveLength(40_000);
      }
      expect(fileWideReads(turns), 'file-wide reads over 20 more turns').toBe(0);
      expect(context.getNodesInFile('a.ts')).toBe(a);
      expect(context.getNodesInFile('b.ts')).toBe(b);
    });

    it('keeps a 40,000-node file asked by name and a 40,000-node file read whole, in turn', () => {
      // The gate's codeigniter/routes shape with both files under the node cache's budget.
      const routes = 'application/config/routes.php';
      const controller = 'application/controllers/Big.php';
      cg.queries.insertNodes([...wideFile(routes, 'r', 40_000), ...wideFile(controller, 'c', 40_000)]);
      const wholeFile = vi.spyOn(cg.queries, 'getNodesByFile');
      const round = (i: number): void => {
        expect(idsNamed(routes, `r${i}`)).toEqual([`r${i}`]);
        expect(context.getNodesInFile(controller)).toHaveLength(40_000);
      };
      for (let i = 0; i < 200; i++) round(i);
      const more = runs.length;
      const whole = wholeFile.mock.calls.length;
      for (let i = 200; i < 400; i++) round(i);
      expect({ wholeReads: wholeFile.mock.calls.length - whole, fileWideReads: fileWideReads(more) }, 'reads for 200 more routes')
        .toEqual({ wholeReads: 0, fileWideReads: 0 });
    });

    describe('three wide files asked by name in turn', () => {
      // Two are kept whole, so one of the three is always out, and is asked one query at a time.
      const files = ['a.ts', 'b.ts', 'c.ts'];
      /** The file of each whole-file read, in order. */
      let wholeReads: string[];
      const round = (i: number): void => {
        for (const file of files) expect(idsNamed(file, `${file[0]}${i}`)).toEqual([`${file[0]}${i}`]);
      };

      beforeEach(() => {
        cg.queries.insertNodes(files.flatMap(file => wideFile(file, file[0]!)));
        wholeReads = [];
        const read = cg.queries.getNodesByFile.bind(cg.queries);
        vi.spyOn(cg.queries, 'getNodesByFile').mockImplementation((filePath: string) => {
          wholeReads.push(filePath);
          return read(filePath);
        });
      });

      it('reads each whole a number of times that grows with the logarithm of its lookups, not with them', () => {
        const rounds = 600;
        for (let i = 0; i < rounds; i++) round(i);
        expect(statistics(), 'SQLite statistics on nodes').toBe(0);
        const most = Math.max(...files.map(file => wholeReads.filter(read => read === file).length));
        expect(most, `whole-file reads of one file over ${rounds} lookups of it`).toBeLessThanOrEqual(Math.log2(rounds));
      }, 120_000);

      it('asks SQLite for each name of the file out of the kept ones once SQLite has statistics', () => {
        // With statistics (every index after the first: runMaintenance's PRAGMA optimize) SQLite
        // plans each of these queries as a search of the name's rows, not of the file's. Before wide
        // files were kept, every name of a wide file was such a query, and nothing was read whole again.
        const db = (cg.queries as unknown as { db: SqliteDatabase }).db;
        db.prepare('ANALYZE').run();
        cg.queries.rebind(db);
        expect(statistics(), 'SQLite statistics on nodes').toBeGreaterThan(0);
        for (let i = 0; i < 100; i++) round(i);
        const whole = wholeReads.length;
        for (let i = 100; i < 300; i++) round(i);
        expect(wholeReads.length - whole, 'whole-file reads over 200 more rounds').toBe(0);
      });
    });

    it('posts a name lookup served from a kept wide file for every reader, as its query posted it', () => {
      // Ruling 190: a read answered from a cache posts its dependency for each reader that asks.
      cg.queries.insertNodes(wideFile('wide.ts', 'w'));
      const posts: string[][] = [];
      const reader = (who: string): ResolutionContext => observeResolutionContext(context, {
        read: (kind: string, key: string, empty = false) => { posts.push([who, kind, key, String(empty)]); },
        captureMemo: (_memo: object, _key: string, read: () => unknown) => read(),
        replayMemo: () => undefined,
        readHierarchy: () => undefined,
      } as never);
      const one = reader('one');
      const two = reader('two');
      const ask = (who: ResolutionContext): string[] => who.getNodesInFileNamed!('wide.ts', 'w0').map(node => node.id);
      const queried = runs.length;
      expect(ask(one)).toEqual(['w0']);
      expect(ask(two)).toEqual(['w0']);
      expect(runs.length - queried, 'statements run by the first two lookups').toBe(2);
      const byQuery = posts.splice(0);
      expect(byQuery.map(([who]) => who)).toEqual(['one', 'two']);
      for (let i = 1; i < 200; i++) expect(one.getNodesInFileNamed!('wide.ts', `w${i}`).map(node => node.id)).toEqual([`w${i}`]);
      posts.length = 0;
      const kept = runs.length;
      expect(ask(one)).toEqual(['w0']);
      expect(ask(two)).toEqual(['w0']);
      expect(fileWideReads(kept), 'lookups served from the kept file').toBe(0);
      expect(posts).toEqual(byQuery);
    });
  });

  it.each(['getNodesByName', 'getNodesByLowerName'] as const)(
    'retains alternating large answer lists for %s', lookup => {
      const filePath = 'bindings.ts';
      const width = 20_000;
      const names = ['left', 'right'];
      cg.queries.insertNodes(names.flatMap(name => Array.from({ length: width }, (_, i): Node => ({
        id: `${name}${i}`, kind: 'constant', name, qualifiedName: name, filePath,
        language: 'typescript', startLine: i + 1, endLine: i + 1,
        startColumn: 0, endColumn: 10, updatedAt: 0,
      }))));
      const read = vi.spyOn(cg.queries, lookup);
      const original = names.map(name => context[lookup](name).map(node => node.id));
      expect(original.map(rows => rows.length)).toEqual([width, width]);
      for (const [index, name] of names.entries()) {
        expect(context[lookup](name).map(node => node.id)).toEqual(original[index]);
      }
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects an oversized package archive before decoding and caches the rejection', () => {
    const relative = sparseArchive();
    const read = vi.spyOn(fs, 'readSync');
    const open = vi.spyOn(fs, 'openSync');
    expect(context.readFile(relative)).toBeNull();
    expect(context.readFile(relative)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(root, relative), 'export const repaired = true;');
    resolver.clearCaches();
    expect(context.readFile(relative)).toBe('export const repaired = true;');
  });

  it('accepts exactly the byte limit and rejects one byte more', () => {
    // Lines, not one run of a letter: a run longer than any name is read blanked (withoutLongRuns).
    const content = 'a\n'.repeat(MAX_SOURCE_FILE_SIZE_BYTES / 2);
    expect(Buffer.byteLength(content)).toBe(MAX_SOURCE_FILE_SIZE_BYTES);
    fs.writeFileSync(path.join(root, 'boundary.ts'), content);
    expect(context.readFile('boundary.ts')).toBe(content);
    fs.appendFileSync(path.join(root, 'boundary.ts'), 'a');
    resolver.clearCaches();
    const read = vi.spyOn(fs, 'readSync');
    expect(context.readFile('boundary.ts')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  describe('a walk over every file', () => {
    function oversizeHeader(): string {
      const fd = fs.openSync(path.join(root, 'generated.h'), 'w');
      try {
        fs.writeSync(fd, 'template <typename T> struct Box {};\nBox<int> box;\n');
        fs.ftruncateSync(fd, MAX_SOURCE_FILE_SIZE_BYTES + 1);
      } finally {
        fs.closeSync(fd);
      }
      return 'generated.h';
    }

    it('reads a file past the content cache, byte for byte', () => {
      fs.writeFileSync(path.join(root, 'small.h'), 'int caf\u00e9;\n');
      expect(context.scanFile!('small.h')).toBe(Buffer.from('int caf\u00e9;\n').toString('latin1'));
      const open = vi.spyOn(fs, 'openSync');
      const read = vi.spyOn(fs, 'readSync');
      context.scanFile!('small.h');
      expect(open).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalled();
    });

    it('leaves an oversize header that names a template unread', () => {
      const header = oversizeHeader();
      const read = vi.spyOn(fs, 'readSync');
      expect(context.scanFile!(header)).toBeNull();
      expect(read).not.toHaveBeenCalled();
    });

    it('accepts exactly the byte limit and rejects one byte more', () => {
      fs.writeFileSync(path.join(root, 'boundary.h'), 'a'.repeat(MAX_SOURCE_FILE_SIZE_BYTES));
      expect(context.scanFile!('boundary.h')).toHaveLength(MAX_SOURCE_FILE_SIZE_BYTES);
      fs.appendFileSync(path.join(root, 'boundary.h'), 'a');
      expect(context.scanFile!('boundary.h')).toBeNull();
    });

    it('gives a namespace alias to every later lookup, read from its text alone', () => {
      fs.writeFileSync(path.join(root, 'a.h'), '// caf\u00e9\nnamespace al = one::two;\n');
      fs.writeFileSync(path.join(root, 'b.txt'), 'namespace not_a_header = one;\n');
      const walk = cppNamespaceAliasWalk(context)!;
      for (const file of ['a.h', 'b.txt']) walk.add(file, context.scanFile!(file)!);
      walk.finish();
      const read = vi.spyOn(fs, 'readSync');
      expect([...cppNamespaceAliases(context)]).toEqual([['al', 'one::two']]);
      expect(read).not.toHaveBeenCalled();
      expect(cppNamespaceAliasWalk(context)).toBeNull();
    });

    it('rejects a directory and a missing file', () => {
      fs.mkdirSync(path.join(root, 'directory'));
      expect(context.scanFile!('directory')).toBeNull();
      expect(context.scanFile!('missing.h')).toBeNull();
    });

    // mkfifo is POSIX-only.
    it.runIf(process.platform !== 'win32')('leaves a FIFO unread, with no writer to wait for', () => {
      execFileSync('mkfifo', [path.join(root, 'blocked.h')]);
      expect(context.scanFile!('blocked.h')).toBeNull();
    });

    it('keeps the pass from reading an oversize header, whatever it names', async () => {
      fs.writeFileSync(path.join(root, 'a.cc'), 'struct Foo { static void Go() {} };\nstruct Bar { static void Go() {} };\ntemplate <typename T> struct Box { void Run() { T::Go(); } };\nBox<Foo> box;\n');
      oversizeHeader();
      await cg.indexAll();
      expect(context.getAllFiles()).toContain('generated.h');
      resolver.clearCaches();
      const read = fs.readSync.bind(fs);
      const sizes: number[] = [];
      vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        sizes.push(fs.fstatSync(args[0]).size);
        return read(...args);
      }) as typeof fs.readSync);
      const edges = await cppTemplateArgumentEdges(cg.queries, context, () => undefined);
      expect(edges.length).toBeGreaterThan(0);
      expect(sizes).not.toEqual([]);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_SOURCE_FILE_SIZE_BYTES);
    });
  });

  it('rejects directories before reading and caches missing files', () => {
    fs.mkdirSync(path.join(root, 'directory'));
    const read = vi.spyOn(fs, 'readSync');
    const open = vi.spyOn(fs, 'openSync');
    for (const name of ['directory', 'missing.ts']) {
      expect(context.readFile(name)).toBeNull();
      expect(context.readFile(name)).toBeNull();
    }
    expect(read).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('skips excluded HAR imports during indexing while preserving source workspace imports', async () => {
    const relative = sparseArchive();
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data/oh-package.json5'), JSON.stringify({ name: 'data', main: 'Index.ets' }));
    fs.writeFileSync(path.join(root, 'data/Index.ets'), 'export class Repository {}\n');
    fs.writeFileSync(path.join(root, 'oh-package.json5'), JSON.stringify({ dependencies: {
      archive: `file:./${relative}`, data: 'file:./data',
    } }));
    fs.writeFileSync(path.join(root, 'MainAbility.ets'),
      "import { RNAbility } from 'archive';\nimport { Repository } from 'data';\n" +
      'export class MainAbility extends RNAbility {}\nexport class Local extends Repository {}\n');
    const archive = path.join(root, relative);
    const { dev, ino } = fs.statSync(archive);
    const archiveReads: string[] = [];
    const isArchiveFd = (fd: number) => {
      const stat = fs.fstatSync(fd);
      return stat.dev === dev && stat.ino === ino;
    };
    const read = fs.readSync.bind(fs);
    vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      if (isArchiveFd(args[0])) archiveReads.push('readSync');
      return read(...args);
    }) as typeof fs.readSync);
    const readFile = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      const file = args[0];
      if (typeof file === 'number' ? isArchiveFd(file) : String(file) === archive) archiveReads.push('readFileSync');
      return readFile(...args);
    }) as typeof fs.readFileSync);
    const open = vi.spyOn(fs, 'openSync');
    await cg.indexAll();
    expect(open.mock.calls.some(([file]) => String(file) === archive)).toBe(true);
    expect(archiveReads).toEqual([]);
    const repository = cg.getNodesByKind('class').find(n => n.name === 'Repository');
    const local = cg.getNodesByKind('class').find(n => n.name === 'Local');
    expect(repository).toBeDefined();
    expect(local).toBeDefined();
    expect(cg.getOutgoingEdges(local!.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'extends', target: repository!.id }),
    ]));
  });
});
