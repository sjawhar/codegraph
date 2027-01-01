/**
 * CODEGRAPH_TRACE_PARSE (parse-trace.ts): a trace records what indexing
 * parsed, and recording it changes neither the graph nor the project.
 *
 * Indexing runs in-process here (no compiled parse worker under Vitest); the
 * parse worker's own path is tested through ParseWorkerPool, which needs the
 * built worker in dist/.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import { ParseWorkerPool } from '../src/extraction/parse-pool';
import { ParseTrace } from '../src/extraction/parse-trace';

const WORKER = path.join(__dirname, '..', 'dist', 'extraction', 'parse-worker.js');
// Bytes no WebAssembly loader accepts: the grammar fails to load, as when its file is missing.
const BROKEN_GRAMMAR = new Uint8Array([0, 1, 2, 3]);

const SAVED = ['CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_KERNEL'] as const;
// Links to files need a privilege on Windows; links to folders there are junctions, which need none.
const POSIX = process.platform !== 'win32';

describe('CODEGRAPH_TRACE_PARSE', () => {
  let scratch: string;
  let root: string;
  let outside: string;
  let graph: CodeGraph | undefined;
  const saved: Partial<Record<(typeof SAVED)[number], string>> = {};

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-parse-trace-')));
    root = path.join(scratch, 'project');
    // A sibling whose name starts with the project's: outside the project all the same.
    outside = path.join(scratch, 'project-trace');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    for (const name of SAVED) saved[name] = process.env[name];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    graph = undefined;
    for (const name of SAVED) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function write(file: string, source: string): void {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }

  async function index(): Promise<CodeGraph> {
    graph = CodeGraph.initSync(root);
    await graph.indexAll();
    return graph;
  }

  function stderr(): () => string {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return () => spy.mock.calls.map(([chunk]) => String(chunk)).join('');
  }

  const paths = (indexed: CodeGraph): string[] => indexed.getFiles().map(file => file.path).sort();

  describe('a trace file inside the project', () => {
    it.each([
      ['named directly', () => path.join(root, 'trace.ts')],
      ['named through a link to the project', () => {
        fs.symlinkSync(root, path.join(outside, 'link'), 'junction');
        return path.join(outside, 'link', 'trace.ts');
      }],
      ['named in a folder of the project that is a link to a folder outside it', () => {
        fs.mkdirSync(path.join(outside, 'logs'));
        fs.symlinkSync(path.join(outside, 'logs'), path.join(root, 'logs'), 'junction');
        return path.join(root, 'logs', 'trace.ts');
      }],
    ])('is refused, so the trace never becomes part of the graph (%s)', async (_label, destination) => {
      write('a.ts', 'export const first = 1;\n');
      const trace = destination();
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      await indexed.sync();

      expect(paths(indexed)).toEqual(['a.ts']);
      expect(fs.existsSync(path.join(root, 'trace.ts'))).toBe(false);
      expect(fs.existsSync(path.join(outside, 'logs', 'trace.ts'))).toBe(false);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is inside the project`);
    });

    it.runIf(POSIX)('is refused when its name reaches the project through a link followed by ..', async () => {
      write('a.ts', 'export const first = 1;\n');
      fs.mkdirSync(path.join(root, 'sub'));
      fs.symlinkSync(path.join(root, 'sub'), path.join(outside, 'link'));
      // As written: `..` after a link is the folder above the link's target, not above the link.
      const trace = `${outside}/link/../trace.ts`;
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      await indexed.sync();

      expect(fs.existsSync(path.join(root, 'trace.ts'))).toBe(false);
      expect(paths(indexed)).toEqual(['a.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is inside the project`);
    });

    it.runIf(POSIX)('is refused when it is a link to a file outside the project', async () => {
      write('a.ts', 'export const first = 1;\n');
      const target = path.join(outside, 'target.ts');
      fs.writeFileSync(target, '');
      const trace = path.join(root, 'trace.ts');
      fs.symlinkSync(target, trace);
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      await index();

      expect(fs.readFileSync(target, 'utf8')).toBe('');
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is inside the project`);
    });

    it('is refused when it is the project directory itself', async () => {
      write('a.ts', 'export const first = 1;\n');
      process.env.CODEGRAPH_TRACE_PARSE = root;
      const reported = stderr();

      const indexed = await index();

      expect(indexed.getFiles().map(file => file.path)).toEqual(['a.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${root} is inside the project`);
    });
  });

  it('records parses in a trace file outside the project, beside it', async () => {
    write('a.ts', 'export const first = 1;\n');
    const trace = path.join(outside, 'trace.ts');
    process.env.CODEGRAPH_TRACE_PARSE = trace;
    const reported = stderr();

    const indexed = await index();
    write('a.ts', 'export const first = 2;\n');
    await indexed.sync();

    expect(fs.readFileSync(trace, 'utf8')).toBe('a.ts\na.ts\n');
    expect(indexed.getFiles().map(file => file.path)).toEqual(['a.ts']);
    expect(reported()).not.toContain('CODEGRAPH_TRACE_PARSE');
  });

  it('reports a trace file it cannot write once for each run, and hands it to no parse', async () => {
    write('a.ts', 'export const first = 1;\n');
    // A directory: every write to it fails with EISDIR.
    process.env.CODEGRAPH_TRACE_PARSE = outside;
    const reported = stderr();

    const indexed = await index();
    write('a.ts', 'export const first = 2;\n');
    await indexed.sync();

    expect(paths(indexed)).toEqual(['a.ts']);
    expect(reported().match(/CODEGRAPH_TRACE_PARSE is incomplete: EISDIR/g)).toHaveLength(2);
    // What indexing hands each parse: no recorder. That parse workers then report nothing
    // more is tested through the CLI (cli-install-init.test.ts), which runs them.
    expect(ParseTrace.start(root)?.recorder).toBeNull();
  });

  describe('a trace file the project reaches under another name', () => {
    it.each([
      ['before indexing', true],
      ['by indexing', false],
    ])('is never indexed, when the project links to its folder and it is made %s', async (_label, made) => {
      write('a.ts', 'export const first = 1;\n');
      fs.writeFileSync(path.join(outside, 'seed.ts'), 'export const seed = 1;\n');
      fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
      const trace = path.join(outside, 'trace.ts');
      if (made) fs.writeFileSync(trace, '');
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      write('a.ts', 'export const first = 2;\n');
      await indexed.sync();

      expect(paths(indexed)).toEqual(['a.ts', 'linked/seed.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is inside the project being indexed (${root}), as linked/trace.ts`);
      if (made) expect(fs.readFileSync(trace, 'utf8')).toBe('');
    });

    it('is taken out of the graph by a sync, when a run without the trace indexed it', async () => {
      write('a.ts', 'export const first = 1;\n');
      fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
      const trace = path.join(outside, 'trace.ts');
      fs.writeFileSync(trace, 'export const earlier = 1;\n');
      const indexed = await index();
      expect(paths(indexed)).toEqual(['a.ts', 'linked/trace.ts']);
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      await indexed.sync();

      expect(paths(indexed)).toEqual(['a.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is inside the project being indexed (${root}), as linked/trace.ts`);
    });

    it('is refused, with the project unchanged, when it is a hard link to a file of the project', async () => {
      write('a.ts', 'export const first = 1;\n');
      const trace = path.join(outside, 'trace.log');
      fs.linkSync(path.join(root, 'a.ts'), trace);
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      await indexed.sync();

      expect(fs.readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe('export const first = 1;\n');
      expect(paths(indexed)).toEqual(['a.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} has more than one name`);
    });

    it.runIf(POSIX)('is refused when it is a link to a file that does not exist, which the first line would make in the project', async () => {
      write('a.ts', 'export const first = 1;\n');
      const trace = path.join(outside, 'trace.log');
      fs.symlinkSync(path.join(root, 'trace.ts'), trace);
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      await indexed.sync();

      expect(fs.existsSync(path.join(root, 'trace.ts'))).toBe(false);
      expect(paths(indexed)).toEqual(['a.ts']);
      expect(reported()).toContain(`CODEGRAPH_TRACE_PARSE is incomplete: ${trace} is a link to a file that does not exist`);
    });
  });

  describe('each run checks the trace again, with nothing kept from an earlier run', () => {
    it('writes a trace refused for one project when indexing another in the same process', async () => {
      write('a.ts', 'export const first = 1;\n');
      const other = path.join(scratch, 'other');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'b.ts'), 'export const second = 2;\n');
      // Inside the first project, outside the second.
      const trace = path.join(root, 'trace.log');
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      (await index()).close();
      await (graph = CodeGraph.initSync(other)).indexAll();

      expect(fs.readFileSync(trace, 'utf8')).toBe('b.ts\n');
      expect(reported().match(/CODEGRAPH_TRACE_PARSE is incomplete/g)).toHaveLength(1);
    });

    it('writes the trace on a later run once its folder exists', async () => {
      write('a.ts', 'export const first = 1;\n');
      const trace = path.join(outside, 'later', 'trace.log');
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      fs.mkdirSync(path.join(outside, 'later'));
      write('a.ts', 'export const first = 2;\n');
      await indexed.sync();

      expect(reported().match(/CODEGRAPH_TRACE_PARSE is incomplete/g)).toHaveLength(1);
      expect(fs.readFileSync(trace, 'utf8')).toBe('a.ts\n');
    });
  });

  it('makes no trace file when a run parses nothing', async () => {
    const trace = path.join(outside, 'trace.log');
    process.env.CODEGRAPH_TRACE_PARSE = trace;
    const reported = stderr();

    await index();

    expect(fs.existsSync(trace)).toBe(false);
    expect(reported()).not.toContain('CODEGRAPH_TRACE_PARSE');
  });

  it('traces a file before its language rewrites the source for the parser (preParse)', async () => {
    process.env.CODEGRAPH_KERNEL = '0';
    write('a.cs', 'class A {}\n');
    const trace = path.join(outside, 'trace.log');
    process.env.CODEGRAPH_TRACE_PARSE = trace;
    const csharp = EXTRACTORS.csharp!;
    const preParse = csharp.preParse!;
    const tracedAtPreParse: string[] = [];
    vi.spyOn(csharp, 'preParse').mockImplementation((source, filePath) => {
      tracedAtPreParse.push(fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '');
      return preParse(source, filePath);
    });

    await index();

    expect(tracedAtPreParse).toEqual(['a.cs\n']);
  });

  describe('a file whose grammar could not be loaded', () => {
    beforeEach(async () => {
      process.env.CODEGRAPH_KERNEL = '0';
      write('bad.py', 'bad: int = 1\n');
      write('good.js', 'export const good = 1;\n');
    });

    it('is not traced when indexing in-process', async () => {
      // The Python grammar fails to load in this process, as with its file moved aside. No
      // other test here reads Python, so none has loaded the grammar before this one.
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await loadGrammarsForLanguages(['python'], { python: BROKEN_GRAMMAR });
      const trace = path.join(outside, 'parse.log');
      process.env.CODEGRAPH_TRACE_PARSE = trace;

      const result = await (graph = CodeGraph.initSync(root)).indexAll();

      expect(result.filesErrored).toBe(1);
      expect(graph.getFiles().map(file => file.path)).toEqual(['good.js']);
      expect(fs.readFileSync(trace, 'utf8')).toBe('good.js\n');
    });

    it.runIf(fs.existsSync(WORKER))('is not traced by a parse worker', async () => {
      const trace = path.join(outside, 'parse.log');
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const pool = new ParseWorkerPool({
        size: 1,
        languages: ['python', 'javascript'],
        workerScriptPath: WORKER,
        grammarBuffers: { python: BROKEN_GRAMMAR },
        onParseTrace: ParseTrace.start(root)!.recorder,
      });
      try {
        const bad = await pool.requestParse({ filePath: 'bad.py', content: 'bad: int = 1\n', language: 'python' });
        const good = await pool.requestParse({ filePath: 'good.js', content: 'export const good = 1;\n', language: 'javascript' });

        expect(bad.errors.map(error => error.code)).toContain('parser_error');
        expect(good.nodes.some(node => node.name === 'good')).toBe(true);
        expect(fs.readFileSync(trace, 'utf8')).toBe('good.js\n');
      } finally {
        await pool.destroy();
      }
    });
  });
});
