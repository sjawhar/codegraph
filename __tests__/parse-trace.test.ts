/**
 * CODEGRAPH_TRACE_PARSE (parse-trace.ts): with the value 1, each run records
 * the files it parses in parse-trace.log in the project's index directory,
 * and tracing changes neither the graph nor any file outside that directory.
 * Each test that traces a run compares it with the same run, untraced, on its
 * own copy of the fixture.
 *
 * Indexing runs in-process here (no compiled parse worker under Vitest); the
 * parse worker's own path is tested through ParseWorkerPool, which needs the
 * built worker in dist/.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';
import { getCodeGraphDir } from '../src/directory';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import { ParseWorkerPool } from '../src/extraction/parse-pool';
import { ParseTrace } from '../src/extraction/parse-trace';

// The device and inode to report for chosen real paths and what is under them
// (the file IDs tests below). Every other stat result is the real one.
const fileIds = vi.hoisted(() => ({ rules: [] as { prefix: string; dev: bigint; ino: bigint }[] }));

async function fakeFileIds(importOriginal: () => Promise<typeof import('fs')>): Promise<typeof import('fs')> {
  const actual = await importOriginal();
  const { basename, dirname, join, sep } = await import('path');
  const rewrite = (real: () => string, stats: any): any => {
    if (!stats || fileIds.rules.length === 0) return stats;
    let file: string;
    try {
      file = real();
    } catch {
      return stats;
    }
    const rule = fileIds.rules.find(r => file === r.prefix || file.startsWith(r.prefix + sep));
    if (!rule) return stats;
    const copy = Object.create(Object.getPrototypeOf(stats), Object.getOwnPropertyDescriptors(stats));
    const big = typeof stats.ino === 'bigint';
    copy.dev = big ? rule.dev : Number(rule.dev);
    copy.ino = big ? rule.ino : Number(rule.ino);
    return copy;
  };
  const faked = {
    statSync: (file: any, options?: any) => rewrite(() => actual.realpathSync(file), actual.statSync(file, options)),
    // The entry itself: a link is not followed.
    lstatSync: (file: any, options?: any) =>
      rewrite(() => join(actual.realpathSync(dirname(String(file))), basename(String(file))), actual.lstatSync(file, options)),
    fstatSync: (fd: number, options?: any) => rewrite(() => actual.readlinkSync(`/proc/self/fd/${fd}`), actual.fstatSync(fd, options)),
  };
  return { ...actual, ...faked, default: { ...actual, ...faked } } as any;
}
vi.mock('fs', fakeFileIds);
vi.mock('node:fs', fakeFileIds);

const DIST = path.join(__dirname, '..', 'dist', 'extraction');
const WORKER = path.join(DIST, 'parse-worker.js');
// Bytes no WebAssembly loader accepts: the grammar fails to load, as when its file is missing.
const BROKEN_GRAMMAR = new Uint8Array([0, 1, 2, 3]);
const INCOMPLETE = 'CODEGRAPH_TRACE_PARSE is incomplete: ';

const SAVED = ['CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_KERNEL', 'CODEGRAPH_DIR'] as const;
// Links to files need a privilege on Windows; links to folders there are junctions, which need none.
const POSIX = process.platform !== 'win32';

const NODE_COLUMNS = 'id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, ' +
  'docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, return_type';

interface Fixture {
  /** The folder that holds the project and the folder beside it. */
  base: string;
  root: string;
  outside: string;
}

/** What a trace could change, read after the run. */
interface Outcome {
  files: unknown[];
  nodes: unknown[];
  /** Every file and folder of the project outside its index directory, with a hash of each file's bytes. */
  project: string[];
  outside: string[];
  warnings: string[];
  /** parse-trace.log in the project's index directory, or null when there is none. */
  trace: string | null;
  indexDir: string;
}

type Trace = (on: boolean) => void;

/** The text of the regular file `file`, or null when there is none (a named pipe is never opened). */
function read(file: string): string | null {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file, 'utf8') : null;
}

function listing(dir: string, base: string, skip?: string): string[] {
  const entries: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (full === skip) continue;
      const relative = path.relative(base, full).split(path.sep).join('/');
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) entries.push(`${relative} (link)`);
      else if (stats.isDirectory()) {
        entries.push(`${relative}/`);
        walk(full);
      } else if (stats.isFile()) entries.push(`${relative} ${createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      else entries.push(`${relative} (not a regular file)`);
    }
  };
  walk(dir);
  return entries;
}

function graphRows(root: string): Pick<Outcome, 'files' | 'nodes'> {
  const db = new DatabaseSync(path.join(getCodeGraphDir(root), 'codegraph.db'), { readOnly: true });
  try {
    return {
      files: db.prepare('SELECT path, content_hash, language, size, node_count, errors, generated FROM files ORDER BY path').all(),
      nodes: db.prepare(`SELECT ${NODE_COLUMNS} FROM nodes ORDER BY id`).all(),
    };
  } finally {
    db.close();
  }
}

const lines = (trace: string | null): string[] | null => trace === null ? null : trace.split('\n').filter(Boolean).sort();

describe('CODEGRAPH_TRACE_PARSE', () => {
  let scratch: string;
  const saved: Partial<Record<(typeof SAVED)[number], string>> = {};
  let stderr: string[];

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-parse-trace-')));
    for (const name of SAVED) saved[name] = process.env[name];
    delete process.env.CODEGRAPH_TRACE_PARSE;
    delete process.env.CODEGRAPH_DIR;
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    fileIds.rules.length = 0;
    vi.restoreAllMocks();
    for (const name of SAVED) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const warnings = (from = 0): string[] => stderr.slice(from).join('').split('\n').filter(line => line.includes('CODEGRAPH_TRACE_PARSE'));

  function fixture(name: string, make: (f: Fixture) => void): Fixture {
    const base = path.join(scratch, name);
    const f = { base, root: path.join(base, 'project'), outside: path.join(base, 'outside') };
    fs.mkdirSync(f.root, { recursive: true });
    fs.mkdirSync(f.outside);
    make(f);
    return f;
  }

  /**
   * Runs `steps` on a new copy of the fixture that `make` writes. Where the
   * steps turn tracing on, CODEGRAPH_TRACE_PARSE is `value` (none when
   * undefined); everywhere else it is unset.
   */
  async function run(
    name: string,
    value: ((f: Fixture) => string) | undefined,
    make: (f: Fixture) => void,
    steps: (graph: CodeGraph, f: Fixture, trace: Trace) => Promise<unknown>,
  ): Promise<Outcome> {
    const f = fixture(name, make);
    const from = stderr.length;
    const trace: Trace = (on) => {
      if (on && value) process.env.CODEGRAPH_TRACE_PARSE = value(f);
      else delete process.env.CODEGRAPH_TRACE_PARSE;
    };
    const graph = CodeGraph.initSync(f.root);
    try {
      await steps(graph, f, trace);
    } finally {
      graph.close();
      delete process.env.CODEGRAPH_TRACE_PARSE;
    }
    const indexDir = getCodeGraphDir(f.root);
    return {
      ...graphRows(f.root),
      project: listing(f.root, f.base, indexDir),
      outside: listing(f.outside, f.base),
      warnings: warnings(from),
      trace: read(path.join(indexDir, 'parse-trace.log')),
      indexDir,
    };
  }

  /** The traced run changed neither the graph nor a file outside the index directory. */
  function expectUntouched(traced: Outcome, untraced: Outcome): void {
    // The comparison reads something: an empty graph would match anything.
    expect(untraced.files.length).toBeGreaterThan(0);
    expect(untraced.nodes.length).toBeGreaterThan(0);
    expect(traced.files).toEqual(untraced.files);
    expect(traced.nodes).toEqual(untraced.nodes);
    expect(traced.project).toEqual(untraced.project);
    expect(traced.outside).toEqual(untraced.outside);
  }

  const notOne = (indexDir: string): string =>
    `${INCOMPLETE}set it to 1 to write the trace to ${path.join(indexDir, 'parse-trace.log')}; this run wrote none`;

  const one = (): string => '1';
  const writeA = (f: Fixture): void => fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 1;\n');

  describe('a value other than 1 is reported once per run, and the run writes no trace', () => {
    const indexThenSync = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
      trace(true);
      await graph.indexAll();
      fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 2;\n');
      await graph.sync();
    };
    const cases: [string, (f: Fixture) => string, (f: Fixture) => void, boolean][] = [
      ['a file outside the project', f => path.join(f.outside, 'trace.log'), writeA, true],
      ['a file in the project', f => path.join(f.root, 'trace.ts'), writeA, true],
      ['a link to a file the project does not have yet', f => path.join(f.outside, 'trace.log'), f => {
        writeA(f);
        fs.symlinkSync(path.join(f.root, 'trace.ts'), path.join(f.outside, 'trace.log'));
      }, POSIX],
      ['a name with .. after a link into the project', f => `${f.outside}/link/../trace.ts`, f => {
        writeA(f);
        fs.mkdirSync(path.join(f.root, 'sub'));
        fs.symlinkSync(path.join(f.root, 'sub'), path.join(f.outside, 'link'));
      }, POSIX],
      ['a name with a trailing slash', f => `${path.join(f.outside, 'trace.log')}/`, writeA, true],
    ];
    for (const [label, value, make, platform] of cases) {
      it.runIf(platform)(`${label}`, async () => {
        const untraced = await run('untraced', undefined, make, indexThenSync);
        const traced = await run('traced', value, make, indexThenSync);

        expectUntouched(traced, untraced);
        expect(traced.trace).toBeNull();
        expect(traced.warnings).toEqual([notOne(traced.indexDir), notOne(traced.indexDir)]);
      });
    }
  });

  describe('with the value 1', () => {
    it('appends each parsed file, once, to parse-trace.log in the index directory', async () => {
      const make = (f: Fixture): void => {
        writeA(f);
        fs.mkdirSync(path.join(f.root, 'nested'));
        fs.writeFileSync(path.join(f.root, 'nested', 'b.ts'), 'export const second = 2;\n');
      };
      const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
        trace(true);
        await graph.indexAll();
        fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 2;\n');
        await graph.sync();
      };
      const untraced = await run('untraced', undefined, make, steps);
      const traced = await run('traced', one, make, steps);

      expectUntouched(traced, untraced);
      expect(traced.indexDir).toBe(path.join(scratch, 'traced', 'project', '.codegraph'));
      expect(lines(traced.trace)).toEqual(['a.ts', 'a.ts', 'nested/b.ts']);
      expect(traced.trace!.split('\n').slice(-2)).toEqual(['a.ts', '']);
      expect(traced.warnings).toEqual([]);
    });

    it('writes it in the directory CODEGRAPH_DIR names', async () => {
      process.env.CODEGRAPH_DIR = '.codegraph-custom';
      const steps = async (graph: CodeGraph, _f: Fixture, trace: Trace): Promise<void> => {
        trace(true);
        await graph.indexAll();
      };
      const untraced = await run('untraced', undefined, writeA, steps);
      const traced = await run('traced', one, writeA, steps);

      expectUntouched(traced, untraced);
      expect(traced.indexDir).toBe(path.join(scratch, 'traced', 'project', '.codegraph-custom'));
      expect(traced.trace).toBe('a.ts\n');
      expect(fs.existsSync(path.join(scratch, 'traced', 'project', '.codegraph'))).toBe(false);
    });

    it('makes an empty trace when a run parses nothing, so the file shows the switch was read', async () => {
      const traced = await run('traced', one, () => {}, async (graph, _f, trace) => {
        trace(true);
        await graph.indexAll();
      });

      expect(traced.trace).toBe('');
      expect(traced.warnings).toEqual([]);
    });

    it('percent-encodes percent signs and line breaks in a path', () => {
      process.env.CODEGRAPH_TRACE_PARSE = '1';
      const trace = ParseTrace.start(scratch)!;
      trace.recorder!('a\nb%c\r.ts');
      trace.close();

      expect(fs.readFileSync(path.join(scratch, 'parse-trace.log'), 'utf8')).toBe('a%0Ab%25c%0D.ts\n');
    });
  });

  describe('a project that links to a folder outside it', () => {
    const linked = (f: Fixture): void => {
      writeA(f);
      fs.writeFileSync(path.join(f.outside, 'seed.ts'), 'export const seed = 1;\n');
      fs.symlinkSync(f.outside, path.join(f.root, 'linked'), 'junction');
    };
    const destination = (f: Fixture): string => path.join(f.outside, 'trace.ts');

    it.each([
      ['1', one],
      ['a file in the linked folder', destination],
    ])('is indexed as untraced, when traced runs are followed by an untraced sync (%s)', async (_label, value) => {
      const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
        trace(true);
        await graph.indexAll();
        fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 2;\n');
        await graph.sync();
        trace(false);
        fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 3;\n');
        await graph.sync();
      };
      const untraced = await run('untraced', undefined, linked, steps);
      const traced = await run('traced', value, linked, steps);

      expectUntouched(traced, untraced);
      if (value === one) expect(lines(traced.trace)).toEqual(['a.ts', 'a.ts', 'linked/seed.ts']);
    });
  });

  describe('a source the project reaches through a link', () => {
    const linkedSource = (f: Fixture): void => {
      writeA(f);
      fs.writeFileSync(path.join(f.outside, 'source.ts'), 'export const linkedSymbol = 2;\n');
      fs.symlinkSync(f.outside, path.join(f.root, 'linked'), 'junction');
    };
    const source = (f: Fixture): string => path.join(f.outside, 'source.ts');

    it.each([
      ['1', one],
      ['the linked source', source],
    ])('stays in the graph through a traced index and a traced sync (%s)', async (_label, value) => {
      const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
        trace(true);
        await graph.indexAll();
        fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 2;\n');
        await graph.sync();
      };
      const untraced = await run('untraced', undefined, linkedSource, steps);
      const traced = await run('traced', value, linkedSource, steps);

      expect(untraced.nodes).toContainEqual(expect.objectContaining({ name: 'linkedSymbol', file_path: 'linked/source.ts' }));
      expectUntouched(traced, untraced);
      if (value === one) expect(lines(traced.trace)).toEqual(['a.ts', 'a.ts', 'linked/source.ts']);
    });

    for (const [entry, reindex] of [
      ['selective indexing', (graph: CodeGraph) => graph.indexFiles(['a.ts'])],
      ['a scoped sync', (graph: CodeGraph) => graph.sync({ paths: ['a.ts'] })],
    ] as const) {
      it.each([
        ['1', one],
        ['the linked source', source],
      ])(`is never written by ${entry}, which traces only the file it parses (%s)`, async (_label, value) => {
        const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
          await graph.indexAll();
          trace(true);
          fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const edited = 3;\n');
          await reindex(graph);
        };
        const untraced = await run('untraced', undefined, linkedSource, steps);
        const traced = await run('traced', value, linkedSource, steps);

        expectUntouched(traced, untraced);
        if (value === one) expect(traced.trace).toBe('a.ts\n');
      });
    }
  });

  // On Windows a file's inode is its file ID and its device the volume's serial
  // number, and neither proves that two names are one file: FAT and exFAT IDs
  // are not stable or unique, ReFS can report -1, and the device is 0 when the
  // volume cannot say. Faked for chosen paths; reading a descriptor's path
  // from /proc makes this Linux only.
  describe('file IDs that Windows can report, faked', () => {
    const MINUS_ONE = 2n ** 64n - 1n;
    const fake = (prefix: string, dev: bigint, ino: bigint): void => {
      fileIds.rules.push({ prefix, dev, ino });
    };
    const writeB = (f: Fixture): void => fs.writeFileSync(path.join(f.root, 'b.ts'), 'export const second = 2;\n');
    const cases: [string, (f: Fixture) => void, (f: Fixture) => string, string, (f: Fixture) => string, { dev?: bigint; ino: bigint }][] = [
      ['a source and the trace both have the ReFS ID -1', f => {
        writeA(f);
        writeB(f);
        fs.writeFileSync(path.join(f.outside, 'trace.log'), '');
        const { dev } = fs.statSync(f.base, { bigint: true });
        for (const file of [path.join(f.root, 'b.ts'), path.join(f.outside, 'trace.log'), path.join(getCodeGraphDir(f.root), 'parse-trace.log')]) {
          fake(file, dev, MINUS_ONE);
        }
      }, f => path.join(f.outside, 'trace.log'), 'b.ts', f => path.join(f.root, 'b.ts'), { ino: MINUS_ONE }],
      ['every file of a linked volume has ID 0', f => {
        writeA(f);
        fs.mkdirSync(path.join(f.outside, 'src'));
        fs.mkdirSync(path.join(f.outside, 'traces'));
        fs.writeFileSync(path.join(f.outside, 'src', 'lib.ts'), 'export const lib = 1;\n');
        fs.symlinkSync(path.join(f.outside, 'src'), path.join(f.root, 'shared'), 'junction');
        fake(f.outside, 7n, 0n);
      }, f => path.join(f.outside, 'traces', 'trace.log'), 'shared/lib.ts', f => path.join(f.outside, 'src', 'lib.ts'), { dev: 7n, ino: 0n }],
      ['every file of the volume has ID 0', f => {
        writeA(f);
        writeB(f);
        fake(f.base, 7n, 0n);
      }, f => path.join(f.outside, 'trace.log'), 'b.ts', f => path.join(f.root, 'b.ts'), { dev: 7n, ino: 0n }],
    ];
    for (const [label, make, named, source, sourceFile, id] of cases) {
      it.runIf(process.platform === 'linux').each([
        ['1', one],
        ['a file outside the project', named],
      ])(`keeps every source in the graph when ${label} (%s)`, async (_label, value) => {
        const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
          trace(true);
          await graph.indexAll();
          fs.writeFileSync(path.join(f.root, 'a.ts'), 'export const first = 2;\n');
          await graph.sync();
        };
        const untraced = await run('untraced', undefined, make, steps);
        const traced = await run('traced', value, make, steps);

        // The IDs are faked: a stat of the source reports them.
        const base = path.join(scratch, 'traced');
        const f = { base, root: path.join(base, 'project'), outside: path.join(base, 'outside') };
        expect(fs.statSync(sourceFile(f), { bigint: true })).toMatchObject(id);
        expect(untraced.files).toContainEqual(expect.objectContaining({ path: source }));
        expectUntouched(traced, untraced);
        if (value === one) {
          expect(lines(traced.trace)).toEqual(['a.ts', 'a.ts', source]);
          expect(traced.warnings).toEqual([]);
        } else {
          expect(traced.warnings).toEqual([notOne(traced.indexDir), notOne(traced.indexDir)]);
        }
      });
    }
  });

  describe('each run opens its own trace, and nothing is kept from an earlier run', () => {
    async function indexBoth(plant: (indexDir: string) => void): Promise<{ a: string; b: string; warnings: string[] }> {
      const a = path.join(scratch, 'a');
      const b = path.join(scratch, 'b');
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      fs.writeFileSync(path.join(a, 'a.ts'), 'export const first = 1;\n');
      fs.writeFileSync(path.join(b, 'b.ts'), 'export const second = 2;\n');
      process.env.CODEGRAPH_TRACE_PARSE = '1';
      for (const root of [a, b]) {
        const graph = CodeGraph.initSync(root);
        try {
          if (root === a) plant(getCodeGraphDir(a));
          await graph.indexAll();
        } finally {
          graph.close();
        }
      }
      return { a: getCodeGraphDir(a), b: getCodeGraphDir(b), warnings: warnings() };
    }

    it('writes each project\'s trace in its own index directory', async () => {
      const { a, b, warnings: reported } = await indexBoth(() => {});

      expect(read(path.join(a, 'parse-trace.log'))).toBe('a.ts\n');
      expect(read(path.join(b, 'parse-trace.log'))).toBe('b.ts\n');
      expect(reported).toEqual([]);
    });

    it('reports a trace that cannot be written once, and writes the next project\'s trace', async () => {
      // A folder: opening it to write fails.
      const { a, b, warnings: reported } = await indexBoth(indexDir => fs.mkdirSync(path.join(indexDir, 'parse-trace.log')));

      expect(reported).toHaveLength(1);
      expect(reported[0]).toContain(INCOMPLETE);
      expect(reported[0]).toContain(path.join(a, 'parse-trace.log'));
      expect(fs.readdirSync(path.join(a, 'parse-trace.log'))).toEqual([]);
      expect(read(path.join(b, 'parse-trace.log'))).toBe('b.ts\n');
    });
  });

  describe('a parse-trace.log that is not a regular file of its own', () => {
    const cases: [string, (f: Fixture, file: string) => void, (file: string) => string][] = [
      ['a hard link to a source', (f, file) => fs.linkSync(path.join(f.root, 'a.ts'), file), file => `${file} is not a regular file with one name`],
      ['a link to a file the project does not have yet', (f, file) => fs.symlinkSync(path.join(f.root, 'x.ts'), file), file => `${file} is a link, not a regular file`],
      ['a named pipe with no reader', (_f, file) => {
        const made = spawnSync('mkfifo', [file]);
        expect(made.status, String(made.stderr ?? made.error)).toBe(0);
      }, file => `${file} is not a regular file`],
    ];
    for (const [label, plant, reason] of cases) {
      it.runIf(POSIX)(`is reported once and written to nowhere: ${label}`, async () => {
        const steps = async (graph: CodeGraph, f: Fixture, trace: Trace): Promise<void> => {
          plant(f, path.join(getCodeGraphDir(f.root), 'parse-trace.log'));
          trace(true);
          await graph.indexAll();
        };
        const untraced = await run('untraced', undefined, writeA, steps);
        const traced = await run('traced', one, writeA, steps);

        expectUntouched(traced, untraced);
        expect(fs.existsSync(path.join(scratch, 'traced', 'project', 'x.ts'))).toBe(false);
        expect(traced.warnings).toEqual([`${INCOMPLETE}${reason(path.join(traced.indexDir, 'parse-trace.log'))}`]);
      });
    }
  });

  // A file size limit on the process cuts a write short; Linux only (prlimit), and the
  // child loads the built module, so this runs where dist/ is built.
  const prlimit = process.platform === 'linux' && spawnSync('prlimit', ['--version']).status === 0;
  it.runIf(prlimit && fs.existsSync(path.join(DIST, 'parse-trace.js')))('reports a write cut short as incomplete', () => {
    const indexDir = path.join(scratch, '.codegraph');
    fs.mkdirSync(indexDir);
    const child = spawnSync('prlimit', ['--fsize=10:10', process.execPath, '-e', `
      const { ParseTrace } = require(process.argv[1]);
      const trace = ParseTrace.start(process.argv[2]);
      trace.recorder('long-file-name.ts');
      trace.close();
    `, path.join(DIST, 'parse-trace.js'), indexDir], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_TRACE_PARSE: '1' },
    });

    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr).toContain(`${INCOMPLETE}EFBIG`);
    expect(fs.readFileSync(path.join(indexDir, 'parse-trace.log'), 'utf8')).toBe('long-file-');
  });

  it('traces a file before its language rewrites the source for the parser (preParse)', async () => {
    process.env.CODEGRAPH_KERNEL = '0';
    const tracedAtPreParse: (string | null)[] = [];
    const csharp = EXTRACTORS.csharp!;
    const preParse = csharp.preParse!;
    let file = '';
    vi.spyOn(csharp, 'preParse').mockImplementation((source, filePath) => {
      tracedAtPreParse.push(read(file));
      return preParse(source, filePath);
    });

    await run('traced', one, f => fs.writeFileSync(path.join(f.root, 'a.cs'), 'class A {}\n'), async (graph, f, trace) => {
      file = path.join(getCodeGraphDir(f.root), 'parse-trace.log');
      trace(true);
      await graph.indexAll();
    });

    expect(tracedAtPreParse).toEqual(['a.cs\n']);
  });

  describe('a file whose grammar could not be loaded', () => {
    const make = (f: Fixture): void => {
      fs.writeFileSync(path.join(f.root, 'bad.py'), 'bad: int = 1\n');
      fs.writeFileSync(path.join(f.root, 'good.js'), 'export const good = 1;\n');
    };

    it('is not traced when indexing in-process', async () => {
      process.env.CODEGRAPH_KERNEL = '0';
      // The Python grammar fails to load in this process, as with its file moved aside. No
      // other test here reads Python, so none has loaded the grammar before this one.
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await loadGrammarsForLanguages(['python'], { python: BROKEN_GRAMMAR });
      let filesErrored = -1;

      const traced = await run('traced', one, make, async (graph, _f, trace) => {
        trace(true);
        filesErrored = (await graph.indexAll()).filesErrored;
      });

      expect(filesErrored).toBe(1);
      expect(traced.files).toEqual([expect.objectContaining({ path: 'good.js' })]);
      expect(traced.trace).toBe('good.js\n');
    });

    it.runIf(fs.existsSync(WORKER))('is not traced by a parse worker', async () => {
      process.env.CODEGRAPH_TRACE_PARSE = '1';
      const trace = ParseTrace.start(scratch)!;
      const pool = new ParseWorkerPool({
        size: 1,
        languages: ['python', 'javascript'],
        workerScriptPath: WORKER,
        grammarBuffers: { python: BROKEN_GRAMMAR },
        onParseTrace: trace.recorder,
      });
      try {
        const bad = await pool.requestParse({ filePath: 'bad.py', content: 'bad: int = 1\n', language: 'python' });
        const good = await pool.requestParse({ filePath: 'good.js', content: 'export const good = 1;\n', language: 'javascript' });

        expect(bad.errors.map(error => error.code)).toContain('parser_error');
        expect(good.nodes.some(node => node.name === 'good')).toBe(true);
        expect(fs.readFileSync(path.join(scratch, 'parse-trace.log'), 'utf8')).toBe('good.js\n');
      } finally {
        await pool.destroy();
        trace.close();
      }
    });
  });
});
