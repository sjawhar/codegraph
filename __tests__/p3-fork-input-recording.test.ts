import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { defaultLogger, setLogger, silentLogger } from '../src/errors';
import { ExtractionOrchestrator } from '../src/extraction';
import { clearProjectConfigCache, loadWebRoot } from '../src/project-config';
import { ReferenceResolver } from '../src/resolution';
import { createInputReader, replayInput, type InputOperation, type InputWitness } from '../src/resolution/input-reader';
import { inputOperationKey, isInputWitness, ReplayInputChecks } from '../src/shared/witnesses';

let root: string;
let graph: CodeGraph;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-p3-fork-input-'));
  graph = CodeGraph.initSync(root);
});

afterEach(() => {
  setLogger(defaultLogger);
  vi.unstubAllEnvs();
  graph.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('keeps module config and PHP stamp reads out of the recorded resolver inputs and reuses unchanged digests', () => {
  fs.writeFileSync(path.join(root, 'go.mod'), 'module example.test/probe\n');
  const tsconfig = path.join(root, 'tsconfig.json');
  fs.writeFileSync(tsconfig, '{"compilerOptions":{"baseUrl":"src"}}');
  fs.writeFileSync(path.join(root, 'codegraph.json'), '{"webRoot":"public"}');
  const checks = new ReplayInputChecks(root, () => false);
  const resolver = new ReferenceResolver(root, graph.queries, checks);
  const observed = () => checks.observed().map(({ op }) => `${op.op}:${op.path}`);
  expect(resolver.getResolutionContext().input.readText('go.mod')).toContain('example.test/probe');
  expect(observed()).toEqual(['readText:go.mod']);
  const tracePath = path.join(root, '.codegraph', 'input-trace.jsonl');
  vi.stubEnv('CODEGRAPH_INPUT_TRACE', tracePath);
  const first = resolver.getModuleConfigSnapshot(null);
  expect(first['go.mod']).toContain('@');
  expect(first['tsconfig.json']).toContain('@');
  expect(first['codegraph.json']).toContain('@');
  expect(resolver.getPhpWebRootSnapshot()).toContain('public');
  // The Cargo crate map is a resolver answer; the stamps add no witness.
  expect(observed()).toEqual(['readText:go.mod', 'derived:.']);
  expect(fs.existsSync(tracePath) ? readTrace(tracePath).filter(op => op.op !== 'derived') : []).toEqual([]);

  // Same size and time, other bytes: an unchanged stamp keeps its digest unread.
  const { atime, mtime } = fs.statSync(tsconfig);
  fs.writeFileSync(tsconfig, '{"compilerOptions":{"baseUrl":"lib"}}');
  fs.utimesSync(tsconfig, atime, mtime);
  const freshChecks = new ReplayInputChecks(root, () => false);
  const fresh = new ReferenceResolver(root, graph.queries, freshChecks);
  expect(fresh.getModuleConfigSnapshot(JSON.stringify(first))).toEqual(first);
  expect(freshChecks.observed()).toEqual([]);
});

it('reports a resolver directory failure without changing the empty result', () => {
  fs.writeFileSync(path.join(root, 'not-a-directory'), 'text');
  fs.mkdirSync(path.join(root, 'good', 'child'), { recursive: true });
  const debug = vi.fn();
  setLogger({ ...silentLogger, debug });
  const context = new ReferenceResolver(root, graph.queries).getResolutionContext();
  expect(context.listDirectories('good')).toEqual(['child']);
  expect(debug).not.toHaveBeenCalled();
  expect(context.listDirectories('not-a-directory')).toEqual([]);
  expect(debug).toHaveBeenCalledWith('Failed to list directory for resolution', expect.objectContaining({ relativePath: 'not-a-directory' }));
});

function readTrace(file: string): InputOperation[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as InputOperation);
}

it('routes standalone framework folder and manifest stamps through the input reader', async () => {
  const tracePath = path.join(root, '.codegraph', 'input-trace.jsonl');
  vi.stubEnv('CODEGRAPH_INPUT_TRACE', tracePath);
  fs.writeFileSync(path.join(root, 'main.c'), 'int main(void) { return 0; }\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  const extractor = new ExtractionOrchestrator(root, graph.queries);
  await extractor.indexAll();
  const initial = readTrace(tracePath);
  expect(initial).toContainEqual(expect.objectContaining({ op: 'list', path: 'packages', profile: 'detection' }));
  expect(initial).toContainEqual(expect.objectContaining({ op: 'readText', path: 'package.json', profile: 'detection' }));
  expect(initial).toContainEqual(expect.objectContaining({ op: 'list', path: 'packages', profile: 'resolver', nullOnError: true }));
  expect(initial).toContainEqual(expect.objectContaining({ op: 'kind', path: 'package.json', profile: 'resolver' }));

  fs.writeFileSync(tracePath, '');
  fs.mkdirSync(path.join(root, 'packages'));
  fs.appendFileSync(path.join(root, 'main.c'), '// changed\n');
  expect((await extractor.sync(undefined, ['main.c'])).detectedFrameworks).toBeDefined();
  const refreshed = readTrace(tracePath);
  expect(refreshed).toContainEqual(expect.objectContaining({ op: 'list', path: 'packages', profile: 'resolver', nullOnError: true }));
  expect(refreshed).toContainEqual(expect.objectContaining({ op: 'kind', path: 'package.json', profile: 'resolver' }));
});

it('keeps default witness keys and separates optional read semantics during replay', () => {
  const observations: InputWitness[] = [];
  const reader = createInputReader(root, witness => observations.push(witness));
  expect(reader.list('empty', { entries: 'directory' })).toEqual([]);
  expect(reader.listOrNull?.('empty', { entries: 'directory' })).toBeNull();
  fs.writeFileSync(path.join(root, 'readme'), 'text');
  expect(reader.readText('readme')).toBe('text');
  expect(reader.readText('readme', { maxBytes: 64 })).toBe('text');
  expect(observations).toHaveLength(4);
  expect(observations.every(isInputWitness)).toBe(true);
  const keys = observations.map(witness => inputOperationKey(witness.op));
  expect(keys[0]).toBe('["list","empty","resolver","directory",null,null]');
  expect(keys[2]).toBe('["readText","readme","resolver",null]');
  expect(new Set(keys).size).toBe(4);
  expect(observations.map(witness => replayInput(root, witness))).toEqual([true, true, true, true]);
  fs.mkdirSync(path.join(root, 'empty'));
  expect(observations.map(witness => replayInput(root, witness))).toEqual([true, false, true, true]);
});

it('uses reader metadata to cache a virtual PHP web root independently of the disk config', () => {
  const config = path.join(root, 'codegraph.json');
  fs.writeFileSync(config, '{"webRoot":"disk"}');
  expect(loadWebRoot(root)).toBe('disk');
  let metadata: fs.Stats | undefined = fs.statSync(config);
  fs.unlinkSync(config);
  const readText = vi.fn(() => '{"webRoot":"./virtual/"}');
  const input = { stat: () => metadata, readText };
  expect(loadWebRoot(root, input)).toBe('virtual');
  expect(loadWebRoot(root, input)).toBe('virtual');
  expect(readText).toHaveBeenCalledExactlyOnceWith(config);
  metadata = undefined;
  expect(loadWebRoot(root, input)).toBeNull();
  expect(readText).toHaveBeenCalledTimes(1);
  fs.writeFileSync(config, '{"webRoot":"disk"}');
  clearProjectConfigCache();
  expect(loadWebRoot(root)).toBe('disk');
});
