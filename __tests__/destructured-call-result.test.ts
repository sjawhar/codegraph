/**
 * A call through a name destructured from a call's result — a composable or
 * a custom hook — reaches the function that callee returns under that key:
 * `const { getDefaultActivityRoute } = useDefaultActivity()` (mealie, where the
 * function is a module-level one the composable returns), `const { t } =
 * useI18n()`, `const { login } = useAuth()` (declared in the hook's body).
 * The local binding used to rule out every cross-file candidate.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { UnresolvedRef } from '../src/resolution/types';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';

let root = '';
let cg: CodeGraph;
const productionPages = ['src/pages/index.ts', 'src/pages/other.ts',
  ...Array.from({ length: 14 }, (_, index) => `src/pages/page-${index}.ts`)];
const testPage = 'src/pages/page.test.ts';
const vuePages = Array.from({ length: 16 }, (_, index) => `src/pages/page-${index}.test.vue`);

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-destructured-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'app', dependencies: { vue: '^3' } }),
    'src/composables/use-default-activity.ts': `function getDefaultActivityRoute(key?: string): string {
  return key ?? '/';
}
export default function useDefaultActivity() {
  return { getDefaultActivityRoute };
}
`,
    'src/hooks/useAuth.ts': `export function useAuth() {
  function login(user: string) {
    return user;
  }
  const logout = () => null;
  return { login, signOut: logout };
}
`,
    'src/pages/index.ts': `import useDefaultActivity from '../composables/use-default-activity';
import { useAuth } from '../hooks/useAuth';
export function go() {
  const { getDefaultActivityRoute } = useDefaultActivity();
  const { login, signOut: leave } = useAuth();
  login('ada');
  leave();
  getDefaultActivityRoute('first');
  return getDefaultActivityRoute('x');
}
`,
  };
  for (const file of [...productionPages, testPage]) files[file] = files['src/pages/index.ts'];
  for (const file of vuePages) files[file] = `<script lang="ts">\n${files[testPage]}</script>`;
  files['src/__mocks__/unused.ts'] = 'export const unusedMock = true;';
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('names destructured from a call', () => {
  it('reach what the callee returns under that key', () => {
    const go = cg.getNodesInFile('src/pages/index.ts').find((n) => n.name === 'go')!;
    const targets = cg
      .getOutgoingEdges(go.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => `${cg.getNode(e.target)!.filePath}:${cg.getNode(e.target)!.name}`);
    expect(targets).toContain('src/composables/use-default-activity.ts:getDefaultActivityRoute');
    expect(targets).toContain('src/hooks/useAuth.ts:login');
  });

  it.each([
    { fileCount: 1, padding: 0 },
    { fileCount: 1, padding: 3_000_000 },
    { fileCount: 2, padding: 3_000_000 },
  ])('reads destructured bindings once per file across witnessed calls ($fileCount files, $padding trailing line feeds)', ({ fileCount, padding }) => {
    const filePaths = ['src/pages/index.ts', 'src/pages/other.ts'].slice(0, fileCount);
    const name = 'getDefaultActivityRoute';
    const target = cg.getNodesInFile('src/composables/use-default-activity.ts').find(node => node.name === name)!;
    const files = filePaths.map(filePath => {
      const filename = path.join(root, filePath);
      return {
        filePath, filename, source: fs.readFileSync(filename, 'utf8'),
        caller: cg.getNodesInFile(filePath).find(node => node.name === 'go')!,
      };
    });
    const calls = [{ line: 8, column: 2 }, { line: 9, column: 9 }].flatMap(position =>
      files.map(({ filePath, caller }) => ({ ...position, filePath, fromNodeId: caller.id })));

    const { db } = createDatabase(':memory:');
    const resolver = new ReferenceResolver(root, cg.queries);
    resolver.clearCaches();
    const dependencies = new ResolutionDependencyCapture(db);
    const observed = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const matchAll = String.prototype.matchAll;
    let scans = 0;
    const scan = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && pattern.source.includes('(?:await\\s+)?') && this.includes(`const { ${name} }`)) scans++;
      return matchAll.call(this, pattern);
    });
    try {
      if (padding) {
        for (const [index, { filename, source }] of files.entries()) {
          fs.writeFileSync(filename, source + '\n'.repeat(padding + index));
        }
      }
      for (const [index, call] of calls.entries()) {
        const ref: UnresolvedRef = {
          ...call, referenceName: name, referenceKind: 'calls', language: 'typescript',
        };
        dependencies.begin(index + 1, call.fromNodeId);
        const outcome = witnesses.capture(ref, undefined, observed, () => undefined, view => ({
          result: resolver.resolveOne(ref, view),
        }));
        expect(outcome.result?.targetNodeId).toBe(target.id);
        dependencies.end(true);
      }
      dependencies.flush();
      expect(db.prepare("SELECT producer, key, empty FROM resolution_dependency_posting WHERE kind = 'source' AND key IN (?, ?) ORDER BY producer")
        .all('src/pages/index.ts', 'src/pages/other.ts')).toEqual(calls.map(({ filePath }, index) => ({
        producer: index + 1, key: filePath, empty: 0,
      })));
      expect(scans).toBe(fileCount);
    } finally {
      scan.mockRestore();
      if (padding) for (const { filename, source } of files) fs.writeFileSync(filename, source);
      db.close();
    }
  });

  it('keeps the production and test view working sets across interleaved calls', () => {
    const name = 'getDefaultActivityRoute';
    const target = cg.getNodesInFile('src/composables/use-default-activity.ts').find(node => node.name === name)!;
    const files = [...productionPages, testPage].map(filePath => ({
      filePath, fromNodeId: cg.getNodesInFile(filePath).find(node => node.name === 'go')!.id,
    }));
    const refs: UnresolvedRef[] = [{ line: 8, column: 2 }, { line: 9, column: 9 }].flatMap(position =>
      files.map(file => ({ ...file, ...position, referenceName: name, referenceKind: 'calls', language: 'typescript' })));
    const resolver = new ReferenceResolver(root, cg.queries);
    expect(cg.getNodesInFile('src/__mocks__/unused.ts').some(node => node.name === 'unusedMock')).toBe(true);
    const matchAll = String.prototype.matchAll;
    let scans = 0;
    const scan = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && pattern.source.includes('(?:await\\s+)?') && this.includes(`const { ${name} }`)) scans++;
      return matchAll.call(this, pattern);
    });
    try {
      const { resolved, unresolved } = resolver.resolveAll(refs);
      expect(unresolved).toEqual([]);
      expect(resolved.map(ref => ref.targetNodeId)).toEqual(refs.map(() => target.id));
      expect(scans).toBe(17);
    } finally {
      scan.mockRestore();
    }
  });

  it('keeps exact and witnessed parse working sets across interleaved calls', async () => {
    const name = 'getDefaultActivityRoute';
    const target = cg.getNodesInFile('src/composables/use-default-activity.ts').find(node => node.name === name)!;
    const files = [...vuePages, testPage].map(filePath => ({
      filePath, caller: cg.getNodesInFile(filePath).find(node => node.name === 'go')!,
    }));
    const refs: UnresolvedRef[] = [{ line: 8, column: 2 }, { line: 9, column: 9 }].flatMap(position =>
      files.map(({ filePath, caller }) => ({
        ...position, line: position.line + Number(caller.language === 'vue'),
        fromNodeId: caller.id, filePath, referenceName: name, referenceKind: 'calls', language: caller.language,
      })));
    const { db } = createDatabase(':memory:');
    const resolver = new ReferenceResolver(root, cg.queries);
    resolver.referenceWitnesses = new ReferenceWitnesses(db, 'capture');
    const matchAll = String.prototype.matchAll;
    let scans = 0;
    const scan = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && pattern.source.includes('(?:await\\s+)?') && this.includes(`const { ${name} }`)) scans++;
      return matchAll.call(this, pattern);
    });
    try {
      const { resolved, unresolved } = await resolver.resolveAndPersistListYielding(refs);
      expect(unresolved).toEqual([]);
      expect(resolved.map(ref => ref.targetNodeId)).toEqual(refs.map(() => target.id));
      expect(db.prepare("SELECT json_extract(key, '$[0]') AS file FROM reference_witness ORDER BY key").all())
        .toEqual([{ file: testPage }, { file: testPage }]);
      expect(scans).toBe(17);
    } finally {
      scan.mockRestore();
      db.close();
    }
  });
});
