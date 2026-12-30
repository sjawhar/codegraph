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

  it.each([0, 3_000_000])('reads destructured bindings once across witnessed calls with %i trailing line feeds', (padding) => {
    const filePath = 'src/pages/index.ts';
    const name = 'getDefaultActivityRoute';
    const caller = cg.getNodesInFile(filePath).find(node => node.name === 'go')!;
    const target = cg.getNodesInFile('src/composables/use-default-activity.ts').find(node => node.name === name)!;
    const filename = path.join(root, filePath);
    const source = fs.readFileSync(filename, 'utf8');
    const calls = source.split('\n').flatMap((line, offset) => {
      const column = line.indexOf(`${name}(`);
      return column < 0 ? [] : [{ line: offset + 1, column }];
    });
    expect(calls).toHaveLength(2);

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
      if (padding) fs.writeFileSync(filename, source + '\n'.repeat(padding));
      for (const [index, call] of calls.entries()) {
        const ref: UnresolvedRef = {
          ...call, fromNodeId: caller.id, referenceName: name, referenceKind: 'calls', filePath, language: 'typescript',
        };
        dependencies.begin(index + 1, caller.id);
        const outcome = witnesses.capture(ref, undefined, observed, () => undefined, view => ({
          result: resolver.resolveOne(ref, view),
        }));
        expect(outcome.result?.targetNodeId).toBe(target.id);
        dependencies.end(true);
      }
      dependencies.flush();
      expect(db.prepare("SELECT producer, empty FROM resolution_dependency_posting WHERE kind = 'source' AND key = ? ORDER BY producer")
        .all(filePath)).toEqual([{ producer: 1, empty: 0 }, { producer: 2, empty: 0 }]);
      expect(scans).toBe(1);
    } finally {
      scan.mockRestore();
      if (padding) fs.writeFileSync(filename, source);
      db.close();
    }
  });
});
