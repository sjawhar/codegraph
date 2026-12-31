import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { defaultLogger, setLogger, silentLogger } from '../src/errors';
import { clearProjectConfigCache, loadExtensionOverrides } from '../src/project-config';
import { ReferenceResolver } from '../src/resolution';
import { readCompileDbIncludeDirs } from '../src/resolution/import-resolver';
import { aliasConfigFields, loadProjectAliases } from '../src/resolution/path-aliases';
import type { ResolutionContext } from '../src/resolution/types';

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

let root: string;
let graph: CodeGraph;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reader-parity-'));
  graph = CodeGraph.initSync(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  setLogger(defaultLogger);
  clearProjectConfigCache();
  graph.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['extension overrides', 'PHP snapshot'])('only warns once when %s reads invalid JSON first', first => {
  const warn = vi.fn();
  setLogger({ ...silentLogger, warn });
  fs.writeFileSync(path.join(root, 'codegraph.json'), '{');
  const resolver = new ReferenceResolver(root, graph.queries);
  if (first === 'PHP snapshot') resolver.getPhpWebRootSnapshot();
  expect(loadExtensionOverrides(root)).toEqual({});
  if (first === 'extension overrides') resolver.getPhpWebRootSnapshot();
  expect(warn).toHaveBeenCalledExactlyOnceWith('Ignoring codegraph.json: not valid JSON', expect.any(Object));
});

it('logs the missing directory searched by a Cargo workspace glob', () => {
  const debug = vi.fn();
  setLogger({ ...silentLogger, debug });
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[workspace]\nmembers = ["missing/*"]\n');
  new ReferenceResolver(root, graph.queries).getModuleConfigSnapshot(null);
  expect(debug).toHaveBeenCalledWith('Failed to list directory for resolution', expect.objectContaining({ relativePath: 'missing' }));
});

it('logs a failed config decode and falls back to jsconfig', () => {
  const debug = vi.fn();
  setLogger({ ...silentLogger, debug });
  const config = path.join(root, 'tsconfig.json');
  const bytes = Buffer.from('{"compilerOptions":{"baseUrl":"decode-overflow"}}');
  fs.writeFileSync(config, bytes);
  fs.writeFileSync(path.join(root, 'jsconfig.json'), '{"compilerOptions":{"baseUrl":"good"}}');
  const overflow = 'Cannot create a string longer than Node supports';
  // The base decodes in readFileSync(fd, encoding). The reader decodes the
  // returned Buffer. Inject the same error at both boundaries for this file.
  const { dev, ino } = fs.statSync(config);
  const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
  vi.mocked(fs.readFileSync).mockImplementation((file, options) => {
    if (typeof file === 'number' && typeof options === 'string' && /^utf-?8$/i.test(options)) {
      const opened = fs.fstatSync(file);
      if (opened.dev === dev && opened.ino === ino) throw new RangeError(overflow);
    }
    return realRead(file, options);
  });
  try {
    const realDecode = Buffer.prototype.toString;
    vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (this: Buffer, encoding, start, end) {
      if (this.equals(bytes)) throw new RangeError(overflow);
      return realDecode.call(this, encoding, start, end);
    });
    expect(aliasConfigFields(config)).toBeNull();
    expect(loadProjectAliases(root)?.baseUrl).toBe(path.join(root, 'good'));
    expect(debug).toHaveBeenCalledWith('path-aliases: failed to parse', { filePath: config, err: `RangeError: ${overflow}` });
  } finally {
    vi.mocked(fs.readFileSync).mockImplementation(realRead);
  }
});

it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('does not record an open denial for a directory probed as source text', () => {
  const denied = path.join(root, 'view.tsx');
  fs.mkdirSync(denied, { mode: 0o000 });
  try {
    expect(fs.statSync(denied).isDirectory()).toBe(true);
    expect(() => fs.openSync(denied, fs.constants.O_RDONLY)).toThrow('EACCES');
    const resolver = new ReferenceResolver(root, graph.queries);
    resolver.trackWorkerReadDenials();
    const probe = resolver as unknown as { fileContainsNow(file: string, needle: string): boolean; workerReadDenials: Set<string> };
    expect(probe.fileContainsNow('view.tsx', 'export')).toBe(false);
    expect([...probe.workerReadDenials]).toEqual([]);
  } finally {
    fs.chmodSync(denied, 0o700);
  }
});

it.runIf(process.platform !== 'win32')('reads a relative compile database through a symlink followed by a parent component', () => {
  const build = path.join(root, 'build');
  fs.mkdirSync(path.join(build, 'nested'), { recursive: true });
  fs.symlinkSync(path.join(build, 'nested'), path.join(root, 'link'));
  const writeDatabase = (directory: string, include: string) => fs.writeFileSync(path.join(directory, 'compile_commands.json'), JSON.stringify([
    { directory: root, arguments: ['cc', `-I${include}`] },
  ]));
  writeDatabase(root, 'lexical');
  writeDatabase(build, 'through-link');
  const relative = path.relative(process.cwd(), root);
  expect(readCompileDbIncludeDirs(`${relative}/compile_commands.json`, root)).toEqual(['lexical']);
  expect(readCompileDbIncludeDirs(`${root}/link/../compile_commands.json`, root)).toEqual(['through-link']);
  expect(readCompileDbIncludeDirs(`${relative}/link/../compile_commands.json`, root)).toEqual(['through-link']);
});

it.runIf(process.platform !== 'win32')('logs the supplied relative project path for a compile database stat failure', () => {
  const debug = vi.fn();
  setLogger({ ...silentLogger, debug });
  fs.symlinkSync('compile_commands.json', path.join(root, 'compile_commands.json'));
  const relative = path.relative(process.cwd(), root);
  const resolver = new ReferenceResolver(relative, graph.queries) as unknown as { context: ResolutionContext };
  expect(resolver.context.getCppIncludeDirs?.()).toEqual([]);
  expect(debug).toHaveBeenCalledWith('Skipping a compile database that cannot be looked at', {
    file: 'compile_commands.json',
    error: expect.stringContaining(`'${path.join(relative, 'compile_commands.json')}'`),
  });
});
