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
import { ParseWorkerPool } from '../src/extraction/parse-pool';
import { parseTraceFile } from '../src/extraction/parse-trace';

const WORKER = path.join(__dirname, '..', 'dist', 'extraction', 'parse-worker.js');
// Bytes no WebAssembly loader accepts: the grammar fails to load, as when its file is missing.
const BROKEN_GRAMMAR = new Uint8Array([0, 1, 2, 3]);

const SAVED = ['CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_KERNEL'] as const;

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

  describe('a trace file inside the project', () => {
    it.each([
      ['named directly', () => path.join(root, 'trace.ts')],
      ['named through a link to the project', () => {
        fs.symlinkSync(root, path.join(outside, 'link'), 'dir');
        return path.join(outside, 'link', 'trace.ts');
      }],
    ])('is refused, so the trace never becomes part of the graph (%s)', async (_label, destination) => {
      write('a.ts', 'export const first = 1;\n');
      const trace = destination();
      process.env.CODEGRAPH_TRACE_PARSE = trace;
      const reported = stderr();

      const indexed = await index();
      await indexed.sync();

      expect(indexed.getFiles().map(file => file.path).sort()).toEqual(['a.ts']);
      expect(fs.existsSync(path.join(root, 'trace.ts'))).toBe(false);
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

  it('reports a trace file it cannot write once, and hands it to no parse', async () => {
    write('a.ts', 'export const first = 1;\n');
    // A directory: every write to it fails with EISDIR.
    process.env.CODEGRAPH_TRACE_PARSE = outside;
    const reported = stderr();

    // What indexing hands each parse worker: no trace, so no worker reports the failure again.
    expect(parseTraceFile(root)).toBeNull();
    expect(parseTraceFile(root)).toBeNull();
    const indexed = await index();

    expect(indexed.getFiles().map(file => file.path)).toEqual(['a.ts']);
    expect(reported().match(/CODEGRAPH_TRACE_PARSE is incomplete: EISDIR/g)).toHaveLength(1);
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
        traceFile: trace,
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
