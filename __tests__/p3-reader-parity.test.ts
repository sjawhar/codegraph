import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { defaultLogger, setLogger, silentLogger } from '../src/errors';
import { ReferenceResolver } from '../src/resolution';
import { readCompileDbIncludeDirs } from '../src/resolution/import-resolver';
import type { ResolutionContext } from '../src/resolution/types';

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

let root: string;
let graph: CodeGraph;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reader-parity-'));
  graph = CodeGraph.initSync(root);
});

afterEach(() => {
  setLogger(defaultLogger);
  graph.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('logs the missing directory searched by a Cargo workspace glob', () => {
  const debug = vi.fn();
  setLogger({ ...silentLogger, debug });
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[workspace]\nmembers = ["missing/*"]\n');
  new ReferenceResolver(root, graph.queries).getModuleConfigSnapshot(null);
  expect(debug).toHaveBeenCalledWith('Failed to list directory for resolution', expect.objectContaining({ relativePath: 'missing' }));
});

it('checks that the source is a regular file before opening it for a substring probe', () => {
  const directory = path.join(root, 'directory.ts');
  const source = path.join(root, 'source.ts');
  fs.mkdirSync(directory);
  fs.writeFileSync(source, 'export const value = 1;');
  const resolver = new ReferenceResolver(root, graph.queries) as unknown as { context: ResolutionContext };
  const open = vi.mocked(fs.openSync);
  open.mockClear();
  expect(resolver.context.fileContains?.('source.ts', 'export')).toBe(true);
  expect(open.mock.calls.some(([file]) => file === source)).toBe(true);
  expect(resolver.context.fileContains?.('directory.ts', 'export')).toBe(false);
  expect(open.mock.calls.map(([file]) => file)).not.toContain(directory);
});

it.runIf(process.platform !== 'win32')('reads a compile database through a symlink followed by a parent component', () => {
  const build = path.join(root, 'build');
  fs.mkdirSync(path.join(build, 'nested'), { recursive: true });
  fs.symlinkSync(path.join(build, 'nested'), path.join(root, 'link'));
  for (const [directory, include] of [[root, 'lexical'], [build, 'through-link']]) {
    fs.writeFileSync(path.join(directory!, 'compile_commands.json'), JSON.stringify([
      { directory: root, arguments: ['cc', `-I${include}`] },
    ]));
  }
  const relative = path.relative(process.cwd(), root);
  expect(readCompileDbIncludeDirs(`${relative}/compile_commands.json`, root)).toEqual(['lexical']);
  expect(readCompileDbIncludeDirs(`${relative}/link/../compile_commands.json`, root)).toEqual(['through-link']);
  expect(readCompileDbIncludeDirs(`${root}/link/../compile_commands.json`, root)).toEqual(['through-link']);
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
