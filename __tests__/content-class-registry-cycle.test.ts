/**
 * The content-class registry (src/resolution/content-classes.ts) is a leaf of
 * the module graph: no module it imports, directly or not, imports it back.
 *
 * On such a cycle, a module that calls the registry while it loads (a
 * top-level `contentClass(...)`, as cpp-namespaces.ts makes) runs before the
 * registry's own body whenever the registry is the first module of the cycle
 * to load, and fails with "Cannot access 'BY_ID' before initialization".
 * Which module loads first is whichever one a test file or an entry point
 * happens to import first, so the fault came and went with import order: five
 * test files that loaded the registry first did not load at all.
 *
 * - The static check walks the value imports (not `import type` or
 *   `export type`) from the registry through src/, and names the cycle it finds.
 * - The load check starts a fresh module graph at the registry and at each
 *   module that imports it, so each module that can load first does.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, test, vi } from 'vitest';

const SRC = path.resolve(__dirname, '..', 'src');
const REGISTRY = path.join(SRC, 'resolution', 'content-classes.ts');

/** The file a relative specifier names, as the module loader resolves it; throws for one it cannot find. */
function resolveSpecifier(from: string, specifier: string): string {
  const base = path.resolve(path.dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${path.relative(SRC, from)}: cannot resolve '${specifier}'`);
}

/** The src/ modules a file imports for their values: `import … from` and `export … from`, not type-only ones. */
function valueImports(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false);
  const imports: string[] = [];
  for (const statement of source.statements) {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) specifier = statement.moduleSpecifier;
    else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;
    const target = resolveSpecifier(file, specifier.text);
    if (/\.tsx?$/.test(target)) imports.push(target);
  }
  return imports;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [file] : [];
  });
}

/** The modules the registry reaches through value imports, each with the module that first imported it. */
function reachedFromRegistry(): Map<string, string | undefined> {
  const importedBy = new Map<string, string | undefined>([[REGISTRY, undefined]]);
  const queue = [REGISTRY];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const next of valueImports(file)) {
      if (importedBy.has(next)) continue;
      importedBy.set(next, file);
      queue.push(next);
    }
  }
  return importedBy;
}

/** The registry's importers, read from the source, so a module that starts to import it is checked too. */
const IMPORTERS = sourceFiles(SRC).filter(file => file !== REGISTRY &&
  fs.readFileSync(file, 'utf8').includes('content-classes') && valueImports(file).includes(REGISTRY));

describe('the content-class registry is on no import cycle', () => {
  test('no module the registry imports, directly or not, imports the registry', () => {
    const reached = reachedFromRegistry();
    // The walk read the registry's own imports: an empty walk is no answer.
    expect(reached.size, 'modules the registry reaches').toBeGreaterThan(1);
    const cycles = [...reached.keys()].filter(file => file !== REGISTRY && valueImports(file).includes(REGISTRY)).map(file => {
      const chain = [REGISTRY];
      for (let at: string | undefined = file; at !== undefined && at !== REGISTRY; at = reached.get(at)) chain.splice(1, 0, at);
      return chain.concat(REGISTRY).map(step => path.relative(SRC, step)).join(' -> ');
    });
    expect(cycles, `import cycles through the registry:\n${cycles.join('\n')}\n`).toEqual([]);
  });

  test('the source names modules that import the registry', () => {
    // The load check below runs once per importer: none found is no answer.
    expect(IMPORTERS.length).toBeGreaterThan(0);
  });

  for (const entry of [REGISTRY, ...IMPORTERS]) {
    const name = path.relative(SRC, entry);
    test(`${name} loads first in a fresh module graph`, async () => {
      vi.resetModules();
      const loaded: Record<string, unknown> = await import(entry);
      expect(Object.keys(loaded).length, `${name} exports`).toBeGreaterThan(0);
    }, 120_000);
  }
});
