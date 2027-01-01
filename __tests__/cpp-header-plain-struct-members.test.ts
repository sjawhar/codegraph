/**
 * A `.h` that holds only plain structs with inline member functions —
 * `struct FastShard { void Clear() {} };`, no `class`, `namespace`,
 * `template`, access section or `using X = …` — reads as C to
 * `detectLanguage` (src/extraction/grammars.ts), and the C grammar has no
 * member function, so `FastShard::Clear` would get no method node and no call
 * could reach it. The same header with a `using Part = Inner;` member reads as
 * C++ and is the control: every test must pass for it.
 *
 * Diagnostic for INFRA-6812 (R9 part c4, C4Hdr): the plain variant is expected
 * to fail until `.h` detection sees a member function in a struct body.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { Node } from '../src/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const lines = (...text: string[]): string => [...text, ''].join('\n');

async function indexed(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-header-plain-struct-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), content);
  return CodeGraph.init(root, { index: true });
}

function callable(cg: CodeGraph, qualifiedName: string): Node {
  const node = [...cg.getNodesByKind('method'), ...cg.getNodesByKind('function')].find((n) => n.qualifiedName === qualifiedName);
  if (!node) throw new Error(`no function or method ${qualifiedName}`);
  return node;
}

/** `calls` callees of a function, as `kind qualifiedName (file)`. */
function calls(cg: CodeGraph, caller: string): string[] {
  return cg
    .getCallees(callable(cg, caller).id)
    .filter((r) => r.edge.kind === 'calls')
    .map((r) => `${r.node.kind} ${r.node.qualifiedName} (${r.node.filePath})`)
    .sort();
}

const USE_CC = lines(
  '#include "shards.h"',
  'void Run() { FastShard{}.Clear(); }',
  'void RunLocal() {',
  '  FastShard s;',
  '  s.Clear();',
  '}',
);

const VARIANTS: Record<string, string> = {
  // The hypothesis: only plain structs with inline member functions.
  plain: lines('struct FastShard { void Clear() {} };'),
  // The control: one `using` member makes the header read as C++.
  using: lines('struct Inner {};', 'struct FastShard {', '  using Part = Inner;', '  void Clear() {}', '};'),
};

for (const [variant, header] of Object.entries(VARIANTS)) {
  describe(`a .h holding struct FastShard with an inline Clear() (${variant})`, () => {
    it(`${variant}: FastShard::Clear is a method node in shards.h`, async () => {
      const cg = await indexed({ 'shards.h': header, 'use.cc': USE_CC });
      try {
        const nodes = cg.getNodesInFile('shards.h');
        const language = nodes.find((n) => n.kind === 'file')?.language;
        const symbols = nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind} ${n.qualifiedName} [${n.language}]`).sort();
        expect(symbols, `shards.h file language ${language}`).toContain('method FastShard::Clear [cpp]');
      } finally {
        cg.close();
      }
    }, 60_000);

    it(`${variant}: FastShard{}.Clear() in use.cc calls FastShard::Clear`, async () => {
      const cg = await indexed({ 'shards.h': header, 'use.cc': USE_CC });
      try {
        expect(calls(cg, 'Run')).toEqual(['method FastShard::Clear (shards.h)']);
      } finally {
        cg.close();
      }
    }, 60_000);

    it(`${variant}: a local FastShard's s.Clear() in use.cc calls FastShard::Clear`, async () => {
      const cg = await indexed({ 'shards.h': header, 'use.cc': USE_CC });
      try {
        expect(calls(cg, 'RunLocal')).toEqual(['method FastShard::Clear (shards.h)']);
      } finally {
        cg.close();
      }
    }, 60_000);
  });
}
