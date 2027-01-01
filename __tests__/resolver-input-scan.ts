/**
 * The scan behind resolver-input-boundary.test.ts: which files resolution and
 * framework detection load, and every place in them that reads the disk, loads
 * a module in any form but an import of a literal name, or makes an input
 * reader. Each such place must be listed, with a reason, in the test's policy;
 * each listed place must still be there.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';

/** By file, then owner (a top-level function, `Class.member`, a top-level constant, or '' for the module's own code), then operation: why the use is allowed. */
export type AllowList = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;

export type FindingKind = 'filesystem' | 'loader' | 'reader';

export interface BoundaryPolicy {
  /** Calls of an `fs` method, or of a disk helper of `diskHelpers`. */
  readonly filesystem: AllowList;
  /** Module loads in any form but an import of a literal specifier. */
  readonly loaders: AllowList;
  /** Where an input reader may be made (`createInputReader`). */
  readonly readers: AllowList;
  /** Local modules whose named exports read the disk, with those names. */
  readonly diskHelpers: Readonly<Record<string, readonly string[]>>;
  /**
   * By file, exported functions that read the disk and that any scanned file
   * may call: why. A call of any other exported function that reads the disk
   * is a read of its caller, and must be listed as one.
   */
  readonly callable: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Folders whose files, and every local module they load, are scanned. */
  readonly roots: readonly string[];
}

export interface BoundaryScan {
  /** The files scanned, project-relative. */
  readonly files: string[];
  /** Each use the policy does not list: `kind file:line owner operation`. */
  readonly violations: string[];
  /** Each listed use the scan did not find: `kind file owner operation: why`. */
  readonly stale: string[];
}

const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;
const NODE_MODULE = /^(?:node:)?module$/;
const READER_MODULE = 'src/resolution/input-reader.ts';
/** Globals that load or evaluate code. */
const LOADER_GLOBALS = new Set(['require', 'module', 'eval', 'Function']);
/** Members of `process` that load native or built-in modules. */
const PROCESS_LOADERS = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'mainModule']);
/** Globals that hold the ones above. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'global']);

const compilerOptions: ts.CompilerOptions = {
  allowJs: true,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  noLib: true,
  noResolve: true,
  types: [],
};

interface Finding {
  kind: FindingKind;
  file: string;
  line: number;
  owner: string;
  operation: string;
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    node = node.expression;
  }
  return node;
}

function memberName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return undefined;
}

function literalSpecifier(node: ts.Expression | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

/** The owner of a top-level statement's node: see AllowList. */
function ownerOf(node: ts.Node): string {
  let statement: ts.Node = node;
  while (statement.parent && !ts.isSourceFile(statement.parent)) statement = statement.parent;
  if (ts.isFunctionDeclaration(statement)) return statement.name?.text ?? 'default';
  if (ts.isClassDeclaration(statement)) {
    const className = statement.name?.text ?? 'default';
    for (let member: ts.Node = node; member !== statement; member = member.parent) {
      if (member.parent === statement) {
        if (ts.isConstructorDeclaration(member)) return `${className}.constructor`;
        const name = ts.isClassElement(member) ? member.name : undefined;
        return name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name))
          ? `${className}.${name.text}`
          : className;
      }
    }
    return className;
  }
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (node.pos >= declaration.pos && node.end <= declaration.end && ts.isIdentifier(declaration.name)) return declaration.name.text;
    }
  }
  return '';
}

/** The file's exported functions and function-valued constants: a caller of one with a disk read reads the disk. */
function exportedFunctions(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const exported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && exported(statement)) names.add(statement.name.text);
    else if (ts.isVariableStatement(statement) && exported(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const value = declaration.initializer && unwrap(declaration.initializer);
        if (ts.isIdentifier(declaration.name) && value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) names.add(declaration.name.text);
      }
    }
  }
  return names;
}

/** Every owner the file declares, '' included. */
function ownersIn(source: ts.SourceFile): Set<string> {
  const owners = new Set<string>(['']);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement)) owners.add(statement.name?.text ?? 'default');
    else if (ts.isClassDeclaration(statement)) {
      const className = statement.name?.text ?? 'default';
      owners.add(className);
      for (const member of statement.members) {
        if (ts.isConstructorDeclaration(member)) owners.add(`${className}.constructor`);
        else if (member.name && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name) || ts.isStringLiteralLike(member.name))) {
          owners.add(`${className}.${member.name.text}`);
        }
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) owners.add(declaration.name.text);
      }
    }
  }
  return owners;
}

/** Whether an identifier is read as a value here, not named as a member, a declaration or a label. */
function isValueUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  if ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) ||
    ts.isImportEqualsDeclaration(parent))) return false;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent) || ts.isMetaProperty(parent)) return false;
  return !(ts.isDeclaration(parent) && ts.getNameOfDeclaration(parent) === node);
}

function inspectSource(
  file: string,
  source: ts.SourceFile,
  policy: BoundaryPolicy,
  localDependency: (specifier: string) => string | undefined,
): Finding[] {
  const findings: Finding[] = [];
  let checker: ts.TypeChecker | undefined;
  function symbol(identifier: ts.Identifier): ts.Symbol | undefined {
    if (!checker) {
      const host = ts.createCompilerHost(compilerOptions);
      host.getSourceFile = (name) => (name === source.fileName ? source : undefined);
      checker = ts.createProgram([source.fileName], compilerOptions, host).getTypeChecker();
    }
    if (ts.isShorthandPropertyAssignment(identifier.parent)) return checker.getShorthandAssignmentValueSymbol(identifier.parent);
    return checker.getSymbolAtLocation(identifier);
  }

  function report(kind: FindingKind, node: ts.Node, operation: string): void {
    findings.push({ kind, file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, owner: ownerOf(node), operation });
  }

  /** Bindings whose every value use is a finding: by declaration, the module it names and the operation a bare use is. */
  const bindings = new Map<ts.Node, { kind: 'fs' | 'helpers' | 'createRequire' | 'reader'; operation?: string; helpers?: readonly string[] }>();

  function bind(specifier: string, clause: ts.ImportClause | undefined, equalsName: ts.Identifier | undefined): void {
    const local = localDependency(specifier);
    const helpers = local ? policy.diskHelpers[local] : undefined;
    const direct = FS_MODULE.test(specifier);
    const readerModule = local === READER_MODULE;
    const nodeModule = NODE_MODULE.test(specifier);
    if (!direct && !helpers && !readerModule && !nodeModule) return;
    const whole = equalsName ?? clause?.name ?? (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name : undefined);
    if (whole) {
      const declaration = equalsName ? whole.parent : clause?.name === whole ? clause : whole.parent;
      if (direct) bindings.set(declaration, { kind: 'fs' });
      else if (helpers) bindings.set(declaration, { kind: 'helpers', helpers });
      else if (nodeModule) bindings.set(declaration, { kind: 'createRequire', helpers: ['createRequire'] });
      else if (readerModule) bindings.set(declaration, { kind: 'reader', helpers: ['createInputReader'] });
    }
    const named = clause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        if (direct) bindings.set(element, { kind: 'fs', operation: imported });
        else if (helpers?.includes(imported)) bindings.set(element, { kind: 'helpers', operation: imported });
        else if (nodeModule && imported === 'createRequire') bindings.set(element, { kind: 'createRequire', operation: imported });
        else if (readerModule && imported === 'createInputReader') bindings.set(element, { kind: 'reader', operation: imported });
      }
    }
  }

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const specifier = literalSpecifier(statement.moduleSpecifier);
      if (specifier !== undefined) bind(specifier, statement.importClause, undefined);
    } else if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly && ts.isExternalModuleReference(statement.moduleReference)) {
      const specifier = literalSpecifier(statement.moduleReference.expression);
      if (specifier !== undefined) bind(specifier, undefined, statement.name);
    }
  }

  /** A load of `specifier` by a literal name: the module is scanned, and `fs` is a read. */
  function literalLoad(specifier: string, at: ts.Node): void {
    if (FS_MODULE.test(specifier)) report('filesystem', at, `import:${specifier}`);
    else localDependency(specifier);
  }

  function useOfBinding(node: ts.Identifier, declaration: ts.Node): void {
    const binding = bindings.get(declaration)!;
    const parent = node.parent;
    const member = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node
      ? memberName(parent)
      : undefined;
    if (binding.operation !== undefined) {
      const kind = binding.kind === 'fs' || binding.kind === 'helpers' ? 'filesystem' : binding.kind === 'reader' ? 'reader' : 'loader';
      report(kind, node, binding.operation);
      return;
    }
    if (binding.kind === 'fs') {
      report('filesystem', node, member ?? 'fs');
    } else if (member === undefined || binding.helpers!.includes(member)) {
      // A whole-module binding that escapes, or the member that reads.
      const kind = binding.kind === 'helpers' ? 'filesystem' : binding.kind === 'reader' ? 'reader' : 'loader';
      report(kind, node, member ?? '*');
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        const named = node.importClause?.namedBindings;
        const onlyTypes = !node.importClause?.name && named && ts.isNamedImports(named) && named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly);
        const specifier = literalSpecifier(node.moduleSpecifier);
        if (!onlyTypes && specifier !== undefined) localDependency(specifier);
      }
      if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
        const specifier = literalSpecifier(node.moduleReference.expression);
        if (specifier !== undefined) localDependency(specifier);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly || !node.moduleSpecifier) return;
      const specifier = literalSpecifier(node.moduleSpecifier);
      if (specifier === undefined) return;
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.filter((e) => !e.isTypeOnly) : undefined;
      if (named && named.length === 0) return;
      const local = localDependency(specifier);
      const helpers = local ? policy.diskHelpers[local] : undefined;
      if (FS_MODULE.test(specifier)) report('filesystem', node.moduleSpecifier, `export:${specifier}`);
      else if (helpers) {
        for (const name of named ? named.map((e) => (e.propertyName ?? e.name).text) : helpers) {
          if (helpers.includes(name)) report('filesystem', node.moduleSpecifier, `export:${name}`);
        }
      }
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = literalSpecifier(node.arguments[0] && unwrap(node.arguments[0]));
      if (specifier === undefined || node.arguments[0]!.kind !== ts.SyntaxKind.StringLiteral && !ts.isNoSubstitutionTemplateLiteral(node.arguments[0]!)) {
        report('loader', node, 'import()');
      } else literalLoad(specifier, node);
    }
    if (ts.isIdentifier(node) && isValueUse(node)) {
      const declaration = symbol(node)?.declarations?.find((d) => bindings.has(d));
      if (declaration) useOfBinding(node, declaration);
      else if (!symbol(node)?.declarations?.length) {
        if (LOADER_GLOBALS.has(node.text)) {
          report('loader', node, node.text);
          // A literal load still brings its module into the scan.
          const call = node.parent;
          if (node.text === 'require' && ts.isCallExpression(call) && call.expression === node) {
            const specifier = literalSpecifier(call.arguments[0]);
            if (specifier !== undefined) literalLoad(specifier, call);
          }
        } else if (node.text === 'process' || GLOBAL_OBJECTS.has(node.text)) {
          const parent = node.parent;
          if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
            const member = memberName(parent);
            if (member === undefined) report('loader', parent, `${node.text}[]`);
            else if (node.text === 'process' && PROCESS_LOADERS.has(member)) report('loader', parent, `process.${member}`);
            else if (GLOBAL_OBJECTS.has(node.text) && (LOADER_GLOBALS.has(member) || member === 'process')) report('loader', parent, `${node.text}.${member}`);
          } else if (GLOBAL_OBJECTS.has(node.text)) report('loader', node, node.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return findings;
}

function sourceFiles(project: string, folder: string): string[] {
  const absolute = path.join(project, folder);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(project, file);
    return entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !/\.d\.[cm]?ts$/.test(file) ? [file] : [];
  });
}

function listed(list: AllowList, finding: Finding): boolean {
  return Object.hasOwn(list[finding.file]?.[finding.owner] ?? {}, finding.operation);
}

/** Scan `project` (a checkout, or a fixture laid out like one) under `policy`. */
export function scanBoundary(project: string, policy: BoundaryPolicy): BoundaryScan {
  const cache = ts.createModuleResolutionCache(project, ts.createCompilerHost(compilerOptions).getCanonicalFileName, compilerOptions);
  const sources = new Map<string, ts.SourceFile>();
  const dependencies = new Map<string, Map<string, string>>();
  const sourceOf = (file: string): ts.SourceFile => {
    let source = sources.get(file);
    if (!source) {
      const absolute = path.join(project, file).split(path.sep).join('/');
      sources.set(file, (source = ts.createSourceFile(absolute, fs.readFileSync(absolute, 'utf8'), ts.ScriptTarget.Latest, true)));
    }
    return source;
  };
  /**
   * One pass over every file the roots load. The first pass finds the
   * disk reads; the second also counts each call of an exported function of
   * a scanned file that reads the disk itself, as a read of its caller.
   */
  const pass = (helpers: BoundaryPolicy['diskHelpers']): Map<string, Finding[]> => {
    const pending = policy.roots.flatMap((root) => sourceFiles(project, root));
    const found = new Map<string, Finding[]>();
    for (let i = 0; i < pending.length; i++) {
      const file = pending[i]!;
      if (found.has(file)) continue;
      const source = sourceOf(file);
      let resolved = dependencies.get(file);
      if (!resolved) dependencies.set(file, (resolved = new Map()));
      found.set(file, inspectSource(file, source, { ...policy, diskHelpers: helpers }, (specifier) => {
        if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return undefined;
        let local = resolved!.get(specifier);
        if (local === undefined) {
          const target = ts.resolveModuleName(specifier, source.fileName, compilerOptions, ts.sys, cache).resolvedModule;
          const relative = target ? path.relative(project, target.resolvedFileName).split(path.sep).join('/') : '';
          local = relative.startsWith('src/') && !/\.d\.[cm]?ts$/.test(relative) ? relative : '';
          resolved!.set(specifier, local);
        }
        if (!local) return undefined;
        if (!found.has(local) && !pending.includes(local)) pending.push(local);
        return local;
      }));
    }
    return found;
  };
  const first = pass(policy.diskHelpers);
  const helpers: Record<string, readonly string[]> = { ...policy.diskHelpers };
  for (const [file, list] of first) {
    if (policy.diskHelpers[file]) continue;
    const exported = exportedFunctions(sourceOf(file));
    const reading = [...new Set(list.filter((f) => f.kind === 'filesystem' && exported.has(f.owner) &&
      !Object.hasOwn(policy.callable[file] ?? {}, f.owner)).map((f) => f.owner))];
    if (reading.length > 0) helpers[file] = reading;
  }
  const findings = pass(helpers);
  const owners = new Map([...findings.keys()].map((file) => [file, ownersIn(sourceOf(file))] as const));
  const files = [...findings.keys()].sort();
  const all = files.flatMap((file) => findings.get(file)!);
  const violations = all
    .filter((finding) => !listed(policy[finding.kind === 'filesystem' ? 'filesystem' : finding.kind === 'loader' ? 'loaders' : 'readers'], finding))
    .map((f) => `${f.kind} ${f.file}:${f.line} ${f.owner || '<top>'} ${f.operation}`);
  const stale: string[] = [];
  for (const [kind, list] of [['filesystem', policy.filesystem], ['loader', policy.loaders], ['reader', policy.readers]] as const) {
    for (const [file, byOwner] of Object.entries(list)) {
      for (const [owner, operations] of Object.entries(byOwner)) {
        for (const operation of Object.keys(operations)) {
          const entry = `${kind} ${file} ${owner || '<top>'} ${operation}`;
          if (!findings.has(file)) stale.push(`${entry}: the file is not scanned`);
          else if (!owners.get(file)!.has(owner)) stale.push(`${entry}: the file has no such owner`);
          else if (!all.some((f) => f.kind === kind && f.file === file && f.owner === owner && f.operation === operation)) {
            stale.push(`${entry}: the owner makes no such use`);
          }
        }
      }
    }
  }
  for (const [file, exports] of Object.entries(policy.callable)) {
    for (const name of Object.keys(exports)) {
      const entry = `callable ${file} ${name}`;
      if (!findings.has(file)) stale.push(`${entry}: the file is not scanned`);
      else if (!exportedFunctions(sourceOf(file)).has(name)) stale.push(`${entry}: the file exports no such function`);
      else if (!first.get(file)!.some((f) => f.kind === 'filesystem' && f.owner === name)) stale.push(`${entry}: the function reads nothing`);
    }
  }
  return { files, violations: [...new Set(violations)], stale };
}

/** Scan a fixture of `files` (path → lines) under `policy`. */
export function scanFixture(files: Readonly<Record<string, readonly string[]>>, policy: BoundaryPolicy): BoundaryScan {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'resolver-input-boundary-'));
  try {
    for (const [file, lines] of Object.entries(files)) {
      const output = path.join(fixture, file);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, lines.join('\n'));
    }
    for (const root of policy.roots) fs.mkdirSync(path.join(fixture, root), { recursive: true });
    return scanBoundary(fixture, policy);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}
