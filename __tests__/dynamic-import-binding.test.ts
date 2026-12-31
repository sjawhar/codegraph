/**
 * Issue #2491: a function imported from a Node built-in names nothing in the
 * project. The static forms (`import { resolve } from 'node:path'`, bare
 * `'fs'`, `require('node:fs')`) stopped linking to same-named project
 * functions in #2120; a DYNAMIC import still did. vite's
 * `const { createServer } = await import('node:http'); return createServer(app)`
 * linked to vite's own `createServer`, and `readFile` from
 * `await import('node:fs/promises')` to a playground helper.
 *
 * The binding counts only where it is in scope: nitro's
 * `async function createWebSocketProxy()` imports crossws's
 * `createWebSocketProxy` inside itself, so the call there is crossws's, while
 * the file's other calls still mean the local function.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { observeResolutionView, type UnresolvedRef } from '../src/resolution/types';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', type: 'module', dependencies: { crossws: '^0.3.0', chalk: '^5.0.0' } }),
  'src/server/index.ts': `export function createServer(app: unknown): unknown { return app; }
`,
  'src/io.ts': `export function readFile(p: string): string { return p; }
export function chalk(s: string): string { return s; }
export class Worker { constructor(readonly file: string) {} }
`,
  'src/helper.ts': `export function helper(): number { return 1; }
`,
  'src/http.ts': `export async function resolveHttpServer(app: unknown) {
  const { createServer } = await import('node:http');
  return createServer(app as never);
}
`,
  'src/wasm.ts': `const instantiateFromFile = async (fileUrl: string) => {
  const { readFile: read, readFile } = await import('node:fs/promises');
  await read(fileUrl);
  return readFile(fileUrl);
};
export async function paint(s: string) {
  const { default: chalk } = await import('chalk');
  return chalk(s);
}
export function later(p: string) {
  return import('node:fs/promises').then(({ readFile }) => readFile(p));
}
export async function spawn() {
  const { Worker } = await import('node:worker_threads');
  return new Worker('x');
}
export async function wrap() {
  const { readFile } = await import('node:fs/promises');
  return [readFile].map((f) => f);
}
export { instantiateFromFile };
`,
  'src/proxy.ts': `async function createWebSocketProxy(opts: string) {
  const { createWebSocketProxy } = await import('crossws');
  return createWebSocketProxy(opts as never);
}
export function outer(o: string) { return createWebSocketProxy(o); }
export async function inner(p: string) {
  if (p) {
    const { readFile } = await import('node:fs/promises');
    await readFile(p);
  }
  return readFile(p);
}
export async function project() {
  const { helper } = await import('./helper');
  return helper();
}
`,
  'src/top.mjs': `const { readFile } = await import('node:fs/promises');
export async function fromTop(p) { return readFile(p); }
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dynamic-import-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
}, 60_000);

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** `file:line name` of every edge of `kinds` leaving `file`. */
function edgesFrom(file: string, kinds: string[]): string[] {
  const out: string[] = [];
  for (const node of cg.getNodesInFile(file)) {
    for (const e of cg.getOutgoingEdges(node.id)) {
      if (!kinds.includes(e.kind)) continue;
      const target = cg.getNode(e.target)!;
      out.push(`${e.line} ${target.filePath}:${target.name}`);
    }
  }
  return out;
}

describe('a name a dynamic import binds from outside the project (#2491)', () => {
  it("never links to a same-named project function: vite's `await import('node:http')`", () => {
    expect(edgesFrom('src/http.ts', ['calls'])).not.toContain('3 src/server/index.ts:createServer');
  });

  it('holds for renamed and default bindings, `.then` destructuring, constructors and function values', () => {
    const edges = edgesFrom('src/wasm.ts', ['calls', 'instantiates', 'references', 'function_ref']);
    expect(edges.filter((e) => e.includes('src/io.ts'))).toEqual([]);
  });

  it('holds for a top-level `await import()` binding', () => {
    expect(edgesFrom('src/top.mjs', ['calls']).filter((e) => e.includes('src/io.ts'))).toEqual([]);
  });

  it("binds only where it is in scope: nitro's function importing its own name", () => {
    const edges = edgesFrom('src/proxy.ts', ['calls']);
    // Inside the function, `createWebSocketProxy(opts)` is crossws's: no self-loop.
    expect(edges).not.toContain('3 src/proxy.ts:createWebSocketProxy');
    // Outside it, the call still means the file's own function.
    expect(edges).toContain('5 src/proxy.ts:createWebSocketProxy');
    // Inside the `if` block the name is node's; after the block it is bound by nothing, as before.
    expect(edges).not.toContain('9 src/io.ts:readFile');
    expect(edges).toContain('11 src/io.ts:readFile');
  });

  it("keeps a dynamic import of the project's own module", () => {
    expect(edgesFrom('src/proxy.ts', ['calls'])).toContain('15 src/helper.ts:helper');
  });

  // A base build wraps the context anew for each witnessed reference. A scan
  // cached by context then re-read the whole file for every reference in it,
  // which was most of the resolve stage's CPU time on this repository's own tree.
  it('scans a file once across witnessed references and records each reference\'s source read', () => {
    const filePath = 'src/proxy.ts';
    const caller = cg.getNodesInFile(filePath).find(node => node.name === 'inner')!;
    const target = cg.getNodesInFile('src/io.ts').find(node => node.name === 'readFile')!;
    const calls = FILES[filePath]!.split('\n').flatMap((line, offset) => {
      const column = line.indexOf('readFile(p)');
      return column < 0 ? [] : [{ line: offset + 1, column }];
    });
    expect(calls.map(call => call.line)).toEqual([9, 11]);

    const { db } = createDatabase(':memory:');
    const resolver = new ReferenceResolver(root, cg.queries);
    resolver.clearCaches();
    const dependencies = new ResolutionDependencyCapture(db);
    const observed = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const matchAll = String.prototype.matchAll;
    let scans = 0;
    const scan = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && pattern.source.includes('await\\s+import') && this.includes('createWebSocketProxy')) scans++;
      return matchAll.call(this, pattern);
    });
    try {
      const targets = calls.map((call, index) => {
        const ref: UnresolvedRef = {
          ...call, fromNodeId: caller.id, referenceName: 'readFile', referenceKind: 'calls', filePath, language: 'typescript',
        };
        dependencies.begin(index + 1, caller.id);
        const outcome = witnesses.capture(ref, undefined, observed, () => undefined, view => ({
          result: resolver.resolveOne(ref, view),
        }));
        dependencies.end(true);
        return outcome.result?.targetNodeId ?? null;
      });
      dependencies.flush();
      // Line 9 is bound by the dynamic import; line 11 is outside its block.
      expect(targets).toEqual([null, target.id]);
      expect(db.prepare("SELECT DISTINCT producer FROM resolution_dependency_posting WHERE kind = 'source' AND key = ? ORDER BY producer")
        .all(filePath)).toEqual([{ producer: 1 }, { producer: 2 }]);
      expect(scans).toBe(1);
    } finally {
      scan.mockRestore();
      db.close();
    }
  });

  // Witnessed views share one scan under their owner. A view that reads other
  // text for the file must get a scan of that text, not the scan of the text
  // an earlier view read.
  it('scans a file again when a witnessed view reads different text for it', () => {
    const filePath = 'src/proxy.ts';
    const original = FILES[filePath]!;
    const edited = original.replace("const { readFile } = await import('node:fs/promises');", 'const ok = await Promise.resolve(p);');
    expect(edited).not.toBe(original);
    const caller = cg.getNodesInFile(filePath).find(node => node.name === 'inner')!;
    const target = cg.getNodesInFile('src/io.ts').find(node => node.name === 'readFile')!;
    const ref: UnresolvedRef = {
      line: 9, column: original.split('\n')[8]!.indexOf('readFile(p)'), fromNodeId: caller.id,
      referenceName: 'readFile', referenceKind: 'calls', filePath, language: 'typescript',
    };
    expect(ref.column).toBeGreaterThan(0);

    const { db } = createDatabase(':memory:');
    const resolver = new ReferenceResolver(root, cg.queries);
    resolver.clearCaches();
    const dependencies = new ResolutionDependencyCapture(db);
    const observed = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    // A view over the same owner whose readFile answers `text` for the file.
    const resolveReading = (text: string, producer: number): string | null => {
      const reading = observeResolutionView(observed, {
        get: (context, property) => property === 'readFile'
          ? (file: string) => file === filePath ? text : context.readFile(file)
          : Reflect.get(context, property),
      }, 'dependencies');
      dependencies.begin(producer, caller.id);
      const outcome = witnesses.capture(ref, undefined, reading, () => undefined, view => ({
        result: resolver.resolveOne(ref, view),
      }));
      dependencies.end(true);
      return outcome.result?.targetNodeId ?? null;
    };
    try {
      // The first text binds line 9 by its dynamic import; the edited text has none there.
      expect([resolveReading(original, 1), resolveReading(edited, 2)]).toEqual([null, target.id]);
    } finally {
      db.close();
    }
  });
});

describe('sync reads the dynamic import an edit adds or removes (#2491)', () => {
  it('drops the name match when the import appears and restores it when it goes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dynamic-import-sync-'));
    const write = (rel: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    };
    const plain = 'export async function a(p: string) {\n  return readFile(p);\n}\n';
    const dynamic = "export async function a(p: string) {\n  const { readFile } = await import('node:fs/promises');\n  return readFile(p);\n}\n";
    write('src/io.ts', 'export function readFile(p: string): string { return p; }\n');
    write('src/use.ts', plain);
    const graph = await CodeGraph.init(dir, { index: true });
    const calls = (): string[] =>
      graph.getNodesInFile('src/use.ts').flatMap((n) =>
        graph.getOutgoingEdges(n.id).filter((e) => e.kind === 'calls').map((e) => `${graph.getNode(e.target)!.filePath}:${graph.getNode(e.target)!.name}`));
    try {
      expect(calls()).toContain('src/io.ts:readFile');
      write('src/use.ts', dynamic);
      await graph.sync();
      expect(calls()).not.toContain('src/io.ts:readFile');
      write('src/use.ts', plain);
      await graph.sync();
      expect(calls()).toContain('src/io.ts:readFile');
    } finally {
      graph.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
