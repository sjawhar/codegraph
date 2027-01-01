/**
 * A large TypeScript file of calls on typed receivers resolves in the time its size asks for.
 *
 * It did not. For each call on a receiver whose type is written (`e: Engine`, `const v: Engine =
 * await make()`), the resolver looked for the type's members of the called name by going through
 * every node of the file that declares the type, so the time grew with the calls times the
 * file's nodes. A file of 0.35 MB in this shape took 10 seconds to resolve on one thread, one of
 * 0.7 MB 35 seconds; the file here took minutes.
 *
 * The case pins two things: that the file is indexed in seconds, and that what the faster lookup
 * decides is what the pass over every node decided. A call on an `Engine` reaches `Engine.run`
 * and not `Decoy.run` of the same name, a call on a `Turbo` reaches the `run` it inherits from
 * `Engine`, and a call on an interface whose `run` is a property, its own or inherited, is linked
 * to no method of that name elsewhere (#3035).
 *
 * The resolver pool is held off, so the time allowed measures the work and not how many cores
 * share it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { Node } from '../src/types';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What the case may take. It takes some seconds, and took minutes. */
const ALLOWED_MS = 60_000;

const MB = 1024 * 1024;

/** `unit(i)` repeated until the text is `bytes` long, between a head and a tail. */
function fill(bytes: number, unit: (i: number) => string, head = '', tail = ''): { text: string; count: number } {
  const parts = [head];
  let length = head.length + tail.length;
  let count = 0;
  for (; length < bytes; count++) {
    const part = unit(count);
    parts.push(part);
    length += part.length;
  }
  parts.push(tail);
  return { text: parts.join(''), count };
}

describe('a large TypeScript file of calls on typed receivers', () => {
  let dir: string;
  let cg: CodeGraph | null = null;
  let workers: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-large-typed-'));
    workers = process.env.CODEGRAPH_RESOLVE_WORKERS;
    process.env.CODEGRAPH_RESOLVE_WORKERS = '0';
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    if (workers === undefined) delete process.env.CODEGRAPH_RESOLVE_WORKERS;
    else process.env.CODEGRAPH_RESOLVE_WORKERS = workers;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes the files, indexes them, and returns how long indexing took. */
  async function index(files: Record<string, string>): Promise<number> {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  it('each call on the method its type declares or inherits, and none on a property\'s name', async () => {
    const head = [
      'class Decoy { run() { return 0; } }',
      'class Engine { run() { return 1; } }',
      'class Turbo extends Engine { boost() { return 2; } }',
      'interface Hooked { run: () => number; }',
      'interface Later extends Hooked { other(): void; }',
      '',
    ].join('\n');
    // Half the file is the nodes every call's lookup went through, half the calls.
    const pad = fill(0.8 * MB, (i) => `  P${i}, Q${i},\n`, 'export enum Pad {\n', '}\n');
    const calls = fill(0.8 * MB, (i) =>
      `export function use${i}(e: Engine) {\n${'  e.run();\n'.repeat(20)}}\n` +
      `export function turbo${i}(t: Turbo) {\n${'  t.run();\n'.repeat(20)}}\n` +
      `export function hook${i}(h: Hooked, l: Later) {\n  h.run();\n  l.run();\n}\n`);
    expect(await index({ 'src/big.ts': head + pad.text + calls.text })).toBeLessThan(ALLOWED_MS);

    const nodes = cg!.getNodesInFile('src/big.ts');
    expect(nodes.filter((n) => n.kind === 'enum_member')).toHaveLength(2 * pad.count);
    const method = (qualifiedName: string): Node => {
      const found = nodes.filter((n) => n.kind === 'method' && n.qualifiedName === qualifiedName);
      expect(found, qualifiedName).toHaveLength(1);
      return found[0]!;
    };
    const callers = (node: Node): string[] => [...new Set(cg!.getCallers(node.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.name))].sort();

    expect(callers(method('Engine::run'))).toEqual(Array.from({ length: calls.count }, (_, i) => [`use${i}`, `turbo${i}`]).flat().sort());
    expect(callers(method('Decoy::run'))).toEqual([]);
    for (const i of [0, Math.floor(calls.count / 2), calls.count - 1]) {
      const hook = nodes.find((n) => n.kind === 'function' && n.name === `hook${i}`)!;
      expect(cg!.getCallees(hook.id).filter((c) => c.edge.kind === 'calls'), hook.name).toEqual([]);
    }
  });
});
