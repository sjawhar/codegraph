import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { defaultLogger, setLogger, silentLogger } from '../src/errors';
import { ReferenceResolver } from '../src/resolution';
import type { InputOperation } from '../src/resolution/input-reader';

describe('project input snapshots and directory probes', () => {
  let root: string;
  let graph: CodeGraph;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-input-snapshot-'));
    graph = CodeGraph.initSync(root);
  });

  afterEach(() => {
    setLogger(defaultLogger);
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads source files through a resolver constructed with a relative project root', () => {
    const project = fs.mkdtempSync(path.join(process.cwd(), 'cg-relative-root-'));
    try {
      const source = 'export function example() { return 1; }';
      fs.writeFileSync(path.join(project, 'example.ts'), source);
      const read = (projectRoot: string) =>
        new ReferenceResolver(projectRoot, graph.queries).getResolutionContext().readFile('example.ts');
      expect(read(project)).toBe(source);
      expect(read(path.relative(process.cwd(), project))).toBe(source);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('records the configuration files read for the snapshot without rereading unchanged text', () => {
    fs.writeFileSync(path.join(root, 'go.mod'), 'module example.test/probe\n');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"src"}}');
    const operations: InputOperation[] = [];
    const resolver = new ReferenceResolver(root, graph.queries, operation => operations.push(operation));
    const first = resolver.getModuleConfigSnapshot(null);
    expect(first['go.mod']).toContain('@');
    expect(first['tsconfig.json']).toContain('@');
    const fileOps = operations.filter(op => op.op === 'readText' || op.op === 'kind');
    expect(fileOps.filter(op => op.op === 'readText').map(op => op.path)).toEqual(expect.arrayContaining(['go.mod', 'tsconfig.json']));
    expect(fileOps.filter(op => op.op === 'kind').map(op => op.path)).toEqual(expect.arrayContaining(['go.mod', 'tsconfig.json']));

    operations.length = 0;
    expect(resolver.getModuleConfigSnapshot(JSON.stringify(first))).toEqual(first);
    expect(operations.filter(op => op.op === 'readText')).toEqual([]);
  });

  it('memoizes absent node_modules directories without retaining entries for every import name', () => {
    const source = `${Array.from({ length: 12 }, (_, n) => `d${n}`).join('/')}/main.ts`;
    fs.mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
    const resolver = new ReferenceResolver(root, graph.queries) as unknown as {
      isInstalledPackage(name: string, fromFile: string): boolean;
      directoryListings: Map<string, Set<string> | null>;
      installedPackages: Map<string, boolean | undefined>;
    };
    for (let n = 0; n < 2_000; n++) expect(resolver.isInstalledPackage(`package-${n}`, source)).toBe(false);
    const missing = [...resolver.directoryListings.keys()].filter(directory => !fs.existsSync(directory));
    expect(missing.length).toBeGreaterThanOrEqual(12);
    const absentEntries = [...resolver.installedPackages.keys()].filter(key => missing.includes(key.split('\0')[0]!));
    expect(absentEntries.length).toBe(0);
    expect(missing.map(directory => resolver.directoryListings.get(directory))).toEqual(missing.map(() => null));

    fs.mkdirSync(path.join(root, 'node_modules', 'installed-probe'), { recursive: true });
    const withPackage = new ReferenceResolver(root, graph.queries) as unknown as typeof resolver;
    expect(withPackage.isInstalledPackage('installed-probe', source)).toBe(true);
  });

  it('logs the resolver directory failure at the path the context requested', () => {
    fs.mkdirSync(path.join(root, 'good', 'child'), { recursive: true });
    fs.writeFileSync(path.join(root, 'not-a-directory'), 'text');
    const records: [string, Record<string, unknown> | undefined][] = [];
    setLogger({ ...silentLogger, debug: (message, info) => records.push([message, info]) });
    const context = new ReferenceResolver(root, graph.queries).getResolutionContext();
    expect(context.listDirectories('good')).toEqual(['child']);
    expect(context.listDirectories('not-a-directory')).toEqual([]);
    expect(records).toContainEqual(['Failed to list directory for resolution', expect.objectContaining({ relativePath: 'not-a-directory' })]);
  });
});
