import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;
const allowed = new Map(Object.entries({
  'src/resolution/input-reader.ts': 'Resolver and detector filesystem operations.',
  'src/resolution/memory-budget.ts': 'Host memory readings set pool size.',
  'src/resolution/kernel-route.ts': 'Appends diagnostic counters only.',
  'src/resolution/resolver-pool.ts': 'Worker program availability and SQLite size set pool size.',
  'src/extraction/index.ts': 'Checkout scanning and source extraction read snapshot inputs. It also checks saved standalone detection stamps.',
  'src/extraction/grammars.ts': 'Reads installed parser assets, whose implementation is pinned by the engine.',
  'src/extraction/kernel/loader.ts': 'Loads the installed native parser, whose implementation is pinned by the engine.',
}));

function isParseTraceWriter(file: string, node: ts.Node): boolean {
  if (file !== 'src/extraction/parse-trace.ts' || !ts.isImportDeclaration(node)) return false;
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  if (clause?.name || !bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return false;
  const [binding] = bindings.elements;
  return binding?.name.text === 'appendFileSync' && binding.propertyName === undefined;
}

function filesystemImports(file: string, text: string): number[] {
  if (allowed.has(file)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier) && FS_MODULE.test(specifier.text) &&
      !isParseTraceWriter(file, node)) {
      lines.push(source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return lines;
}

const root = path.join(__dirname, '..');

function sourceFiles(folder: string): string[] {
  return fs.readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap(entry => {
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.isFile() && file.endsWith('.ts') ? [file] : [];
  });
}

describe('resolution input boundary', () => {
  it('detects static imports, require calls and dynamic imports outside the allow-list', () => {
    expect(filesystemImports('src/resolution/synthetic-worker.ts', [
      "import { statSync } from 'fs';",
      "const fs = require('node:fs');",
      "const pending = import('fs/promises');",
      "import fsp = require('node:fs/promises');",
      "import notFs from 'safe-fs';",
    ].join('\n'))).toEqual([1, 2, 3, 4]);
    expect(filesystemImports('src/extraction/parse-trace.ts', [
      "import { appendFileSync } from 'node:fs';",
      "import { readFileSync } from 'node:fs';",
    ].join('\n'))).toEqual([2]);
  });

  it('routes filesystem access in resolution and extraction through the reviewed boundaries', () => {
    const files = [...sourceFiles('src/resolution'), ...sourceFiles('src/extraction')];
    expect(files).toContain('src/resolution/resolver-worker.ts');
    expect(files).toContain('src/extraction/parse-worker.ts');
    expect(files.flatMap(file => filesystemImports(file, fs.readFileSync(path.join(root, file), 'utf8'))
      .map(line => `${file}:${line}`))).toEqual([]);
  });
});
