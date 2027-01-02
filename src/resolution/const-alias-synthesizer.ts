/**
 * A module-level value that hands a function on.
 *
 *   export const extname = (isWin ? win32.extname : posix.extname);
 *   export const lexer = _Lexer.lex;
 *   export const parse = marked;
 *   const $ = dom.$;
 *
 * Calling `extname` runs one of two methods, yet no call to either is written
 * anywhere: the initializer only names them. An import of `extname` rightly
 * lands on the const (#2945), and the const had no edge to what it holds, so
 * every flow through it stopped there.
 *
 * This pass reads each value's initializer and links it to every function the
 * initializer can hand on: a `calls` edge from the value, `provenance:
 * 'heuristic'`, `synthesizedBy: 'const-alias'`, `via` the name as written and
 * `registeredAt` the declaration. A conditional, `??` and `||` link each arm.
 * It reads the `signature` extraction keeps, as the thunk pass does, so most
 * of the work needs no file and both engines feed it alike.
 *
 * A wrong edge is worse than none, so every name has to reach a real binding:
 * the file's own declaration or one of its imports, then the members of that.
 * `const keys = Object.keys` is not a project's `keys`, and `const h =
 * settings.handler` is no `handler` method, whatever the project declares. A
 * name that ends on data (`win32.sep`, `Color.Red`, a class) links nothing.
 */

import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND, type DerivedRead } from '../shared/resolution-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import { inputOperationKey } from '../shared/witnesses';
import type { ResolutionContext, UnresolvedRef } from './types';
import type { MaybeYield } from './cooperative-yield';
import { isGeneratedFile } from '../extraction/generated-detection';
import { ambientDeclarationFileIndex } from './ambient-modules';
import { PACKAGE_INVENTORY_KIND } from './manifest-scope';
import { stripCommentsForRegex } from './strip-comments';
import { matchBracket, skipString } from './frameworks/object-literal';
import { declarationText, initializerAt } from './frameworks/react';
import { isStatedDefaultExport, resolveImportPath, resolveViaImport } from './import-resolver';
import { resolveObjectLiteralBinding, resolveObjectLiteralMember } from './name-matcher';
import { FN_KINDS } from './synth-utils';
import { nodesNamed } from './nodes-around';
import { SynthesisReads } from './synthesis-reads';

const ALIAS_KINDS = ['constant', 'variable'] as const;
const ALIAS_LANGUAGES = ['typescript', 'javascript', 'tsx', 'jsx'];

/** What a file's own top-level name can be, for a value to name it or a member of it. */
const BINDING_KINDS: ReadonlySet<string> = new Set(['function', 'component', 'class', 'constant', 'variable']);

/** Words shaped like a name that bind nothing a value could hand on. */
const NOT_A_BINDING: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined', 'this', 'super', 'NaN', 'Infinity']);

const NAME_PATH = /^[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*$/;
const CAST_AT = /\s+(?:as|satisfies)\s/y;

/** `useAuth as jest.Mock`: what a test holds to set a mock up. The function it names never runs there. */
const MOCK_TYPE = /\bMock/;

/** How far a conditional may nest in its own arms before it is no alias a person wrote. */
const MAX_NESTING = 8;

/** What extraction keeps of an initializer in `signature`, before its `...`. */
const SIGNATURE_CHARS = 100;

/** Changed definitions a sync looks each alias up by. Past this it has changed enough to redraw them all. */
const MAX_NAMES_LOOKED_UP = 64;

/** An initializer that opens as an object, an array, a string, a number or a `new`, which is no name. */
const OPENS_AS_NO_NAME = /^(?:[{['"`\d]|new\s)/;

/** `createIcon(`, `nls.localize(`, `register<State>(`: the paren an initializer's call opens with. */
const OPENS_AS_CALL = /^[\w$.]+(?:<[^(]*>)?\s*\(/;

interface TopLevel {
  /** The arms of a conditional, or the operands of a `??` / `||` chain. */
  operands: string[] | null;
  /** Where an `as` or `satisfies` cast starts, or -1. */
  cast: number;
}

/**
 * What `code` does at its own top level, past its strings and brackets. Null
 * when it can't be read that way, or is an arrow function: `x => x ? a : b`
 * hands on no name it writes.
 */
function readTopLevel(code: string): TopLevel | null {
  const operands: string[] = [];
  let question = -1;
  let nested = 0;
  let start = 0;
  let cast = -1;
  for (let i = 0; i < code.length && cast < 0; i++) {
    const ch = code[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipString(code, i);
      if (i < 0) return null;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      i = matchBracket(code, i);
      if (i < 0) return null;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      return null;
    } else if (ch === '?') {
      if (code[i + 1] === '?') {
        if (question < 0) {
          operands.push(code.slice(start, i));
          start = i + 2;
        }
        i++;
      } else if (code[i + 1] !== '.' || /\d/.test(code[i + 2] ?? '')) {
        if (question < 0) question = i;
        else nested++;
      }
    } else if (ch === ':' && question >= 0) {
      if (nested-- === 0) return { operands: [code.slice(question + 1, i), code.slice(i + 1)], cast: -1 };
    } else if (ch === '|' && code[i + 1] === '|') {
      if (question < 0) {
        operands.push(code.slice(start, i));
        start = i + 2;
      }
      i++;
    } else if (question < 0) {
      if (ch === '=' && code[i + 1] === '>' && operands.length === 0) return null;
      CAST_AT.lastIndex = i;
      if (CAST_AT.test(code)) cast = i;
    }
  }
  if (question >= 0) return null;
  if (operands.length === 0) return { operands: null, cast };
  operands.push(code.slice(start));
  return { operands, cast: -1 };
}

function pathsIn(code: string, nesting: number): string[] {
  const text = code.trim();
  if (!text || nesting > MAX_NESTING) return [];
  const top = readTopLevel(text);
  if (!top) return [];
  if (top.operands) return top.operands.flatMap((operand) => pathsIn(operand, nesting + 1));
  if (top.cast >= 0) return MOCK_TYPE.test(text.slice(top.cast)) ? [] : pathsIn(text.slice(0, top.cast), nesting + 1);
  if (text.endsWith('!')) return pathsIn(text.slice(0, -1), nesting + 1);
  if (text.startsWith('(')) {
    return matchBracket(text, 0) === text.length - 1 ? pathsIn(text.slice(1, -1), nesting + 1) : [];
  }
  if (!NAME_PATH.test(text)) return [];
  const path = text.replace(/[\s?]/g, '');
  return NOT_A_BINDING.has(path.split('.')[0]!) ? [] : [path];
}

/**
 * The names an initializer hands on, dotted: `a.b` for `a.b`, `a?.b`, `(a.b)`
 * and `a.b as F`, both arms of a conditional, every operand of `??` and `||`.
 * A call, a `bind`, `new`, a literal, an `&&` or a cast to a mock hands on no
 * name it writes, and an arm that is one of those is just left out.
 */
export function aliasedPaths(initializer: string): string[] {
  const code = /\/[/*]/.test(initializer) ? stripCommentsForRegex(initializer, 'typescript') : initializer;
  return [...new Set(pathsIn(code, 0))];
}

/**
 * A module-level value's initializer: what extraction kept, or the declaration
 * itself where it kept only the start (vue's `queuePostRenderEffect`, whose
 * conditional runs past that). Null for an initializer that can't hand a name on.
 */
function initializerOf(value: Node, ctx: ResolutionContext): string | null {
  if (value.qualifiedName !== value.name || !value.signature?.startsWith('= ')) return null;
  const kept = value.signature.slice(2);
  if (OPENS_AS_NO_NAME.test(kept)) return null;
  if (kept.length < SIGNATURE_CHARS || !kept.endsWith('...')) return kept;
  // Most long initializers are one call, and its arguments are no reason to open the file.
  const call = OPENS_AS_CALL.exec(kept);
  if (call && matchBracket(kept, call[0].length - 1) < 0) return null;
  const code = stripCommentsForRegex(declarationText(value, ctx), 'typescript');
  const at = initializerAt(code, value.name.length);
  return at < 0 ? null : code.slice(at);
}

/** What `file` declares as `name` at its own top level. */
function ownBinding(name: string, file: string, ctx: ResolutionContext): Node | undefined {
  return (ctx.getNodesInFileNamed?.(file, name) ?? nodesNamed(ctx, file, name).filter((n) => n.name === name))
    .find((n) => n.qualifiedName === name && BINDING_KINDS.has(n.kind));
}

/** The `member` of what `owner` is: a class's static, or a member of an object literal, written there or only named. */
function memberOf(owner: Node, member: string, at: UnresolvedRef, ctx: ResolutionContext): Node | null {
  if (owner.kind === 'class') {
    return ctx.getNodesByQualifiedName(`${owner.qualifiedName}::${member}`)
      .find((n) => n.filePath === owner.filePath && n.kind === 'method' && n.isStatic) ?? null;
  }
  const ref = { ...at, referenceName: member };
  const hit = resolveObjectLiteralMember(owner, member, ref, ctx, 0.9, 'import') ??
    resolveObjectLiteralBinding(owner, member, ref, ctx);
  return hit ? ctx.getNodeById?.(hit.targetNodeId) ?? null : null;
}

/**
 * The node a dotted name reaches from `alias`, through the file's imports and
 * then its own top level, never by the name alone. An import comes first: a
 * CommonJS `const m = require('./m')` is a const of the file and also the
 * module. A default import counts only where the module states it: elsewhere
 * the resolver falls back on a guess at the first export, and an edge from here
 * would present that guess as fact.
 */
function aliasTarget(path: string, alias: Node, ctx: ResolutionContext): Node | null {
  const at: UnresolvedRef = {
    fromNodeId: alias.id,
    referenceName: path,
    referenceKind: 'calls',
    line: alias.startLine,
    column: alias.startColumn,
    filePath: alias.filePath,
    language: alias.language,
  };
  const [root, ...members] = path.split('.') as [string, ...string[]];
  const binding = ctx.getImportMappings(alias.filePath, alias.language).find((m) => m.localName === root);
  ctx.observeDependency?.('import-name', JSON.stringify([alias.filePath, root]), binding === undefined);
  let target: Node | null;
  if (binding) {
    // `ns.f` is the module's export `f`, and an import of a symbol is that symbol.
    if (binding.isNamespace && members.length === 0) return null;
    const referenceName = binding.isNamespace ? `${root}.${members.shift()!}` : root;
    const hit = ctx.resolveImport?.({ ...at, referenceName });
    target = hit ? ctx.getNodeById?.(hit.targetNodeId) ?? null : null;
    if (target && binding.isDefault && !isStatedDefaultExport(target, ctx)) return null;
  } else {
    target = ownBinding(root, alias.filePath, ctx) ?? null;
  }
  for (const member of members) {
    if (!target) return null;
    target = memberOf(target, member, at, ctx);
  }
  return target;
}

const isValue = (n: Node): boolean => n.kind === 'constant' || n.kind === 'variable';

const JS_FILE = /\.[cm]?[jt]sx?$/;

/** A declaration at the start of a line whose value opens like an alias: a name or a paren, and no call on that line. */
const ALIAS_SHAPE = /^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+[\w$]+[^=\n;]*=[ \t\r\n]*[(A-Za-z_$][^;\n(]*(?:[;\n]|$)/m;

/** Input gate for the pass: whether a file may declare an alias. A false yes costs one refresh, so it stays loose. */
export function hasConstAliasShape(filePath: string, content: string): boolean {
  return JS_FILE.test(filePath) && ALIAS_SHAPE.test(content);
}

/**
 * Whether a value in the project names one of the definitions a sync just
 * changed. `const late = fns.join` gets its edge from a sync that adds `join`
 * to `fns.ts`, a file with nothing else to mark it as read by a pass, and the
 * alias's own file is not among those it touches.
 */
export function aliasMayName(queries: QueryBuilder, defined: readonly Node[]): boolean {
  const names = new Set(defined.filter((n) => ALIAS_LANGUAGES.includes(n.language) && (FN_KINDS.has(n.kind) || isValue(n))).map((n) => n.name));
  if (names.size === 0) return false;
  if (names.size > MAX_NAMES_LOOKED_UP) return true;
  return queries.getTopLevelSignaturesMentioning(ALIAS_KINDS, ALIAS_LANGUAGES, [...names]).some((signature) =>
    signature.startsWith('= ') && aliasedPaths(signature.slice(2)).some((path) => names.has(path.slice(path.lastIndexOf('.') + 1))));
}

export const CONST_ALIAS_PASS = 'constAliasEdges';
export const CONST_ALIAS_BOUNDARY = 'callback-const-alias';
export const CONST_ALIAS_INPUT = 'alias-input';
export const CONST_ALIAS_VALUE = 'alias-value';
export const CONST_ALIAS_LIVE = 'alias-live';
export const CONST_ALIAS_PAIR = 'proposal-pair';
export const CONST_ALIAS_FORMAT = '1';

export interface ConstAliasBinding {
  id: string;
  line: number;
  links: readonly { target: string; value: boolean; via: string }[];
}

export interface ConstAliasFile {
  file: string;
  reads: readonly DerivedRead[];
  bindings: readonly ConstAliasBinding[];
}

export interface ConstAliasPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

/**
 * The project-wide enumerations a scoped evaluation cannot key. The package, workspace and
 * declaration-file inventories are keyed reads (trackedConstAliasContext), so only these throw.
 */
type ConstAliasInventory = 'project-files' | 'nodes-by-kind';

export class ConstAliasGlobalRead extends Error {
  constructor(readonly inventory: ConstAliasInventory) {
    super(`Constant alias needs ${inventory}`);
  }
}

export function constAliasReady(): ConstAliasPartition {
  const boundary = CONST_ALIAS_BOUNDARY;
  const pass = CONST_ALIAS_PASS;
  return { boundary, pass, partition: '', reads: [
    { boundary, pass, partition: '', lookupKind: 'format', lookupKey: CONST_ALIAS_FORMAT, empty: false },
  ], proposals: [] };
}

export function isConstAliasCandidate(node: Node): boolean {
  return isValue(node) && ALIAS_LANGUAGES.includes(node.language) &&
    node.qualifiedName === node.name && node.signature?.startsWith('= ') === true && !isGeneratedFile(node.filePath);
}

function trackedConstAliasContext(
  context: ResolutionContext, reads: SynthesisReads, scoped: boolean, overSourceLimit?: (file: string) => boolean,
): ResolutionContext {
  const view = reads.context(context);
  const inventory = (kind: ConstAliasInventory): never => { throw new ConstAliasGlobalRead(kind); };
  if (scoped) {
    view.getAllFiles = () => inventory('project-files');
    view.getNodesByKind = () => inventory('nodes-by-kind');
    if (context.iterateNodesByKind) view.iterateNodesByKind = () => inventory('nodes-by-kind');
  }
  const observe = view.observeDependency!;
  view.observeDependency = (kind, key, empty) => {
    // The resolver observes the workspace inventory only while its workspace map is cold, so the
    // read would depend on which partition filled the map. getWorkspacePackages below posts
    // `workspace-set` '' for every answer, and a workspace manifest's edit touches that key.
    if (kind === 'workspace-manifest-inventory') {
      observe('workspace-set', key, empty);
      return;
    }
    observe(kind, key, empty);
    // A name's inventory answer (inventoryKey) is touched only where a resolver reader posted the
    // same key. The whole-domain key is touched by every package.json edit and every file added or
    // deleted (dependency-selection.ts), which is what can move the project's own package names.
    if (kind === PACKAGE_INVENTORY_KIND && key !== '') observe(PACKAGE_INVENTORY_KIND, '');
    // The import resolver's export-index contact also covers memoized default
    // export text, which it may not reopen for this reader.
    if (kind === 'graph-file') observe('source', key);
  };
  if (context.getNodesInFileNamed) view.getNodesInFileNamed = (file, name) => {
    const nodes = context.getNodesInFileNamed!(file, name);
    reads.read('graph-file', file, nodes.length === 0);
    reads.read('file-name', JSON.stringify([file, name]), nodes.length === 0);
    return nodes;
  };
  if (context.getExportedNodesInFile) view.getExportedNodesInFile = file => {
    const nodes = context.getExportedNodesInFile!(file);
    reads.read('graph-file', file, nodes.length === 0);
    return nodes;
  };
  view.getNodesByQualifiedName = name => {
    const nodes = context.getNodesByQualifiedName(name);
    reads.read('qualified', name, nodes.length === 0);
    return nodes;
  };
  if (context.getMethodMatches) view.getMethodMatches = (type, name, language) => {
    const nodes = context.getMethodMatches!(type, name, language);
    reads.read('name', name, nodes.length === 0);
    return nodes;
  };
  if (context.getSupertypeNodes) view.getSupertypeNodes = node => {
    const parents = context.getSupertypeNodes!(node);
    reads.read('outgoing', JSON.stringify([node, 'extends']), parents.length === 0);
    reads.read('outgoing', JSON.stringify([node, 'implements']), parents.length === 0);
    for (const parent of parents) reads.read('node', parent.id);
    return parents;
  };
  if (context.isAbsentName) view.isAbsentName = name => {
    const absent = context.isAbsentName!(name);
    reads.read('name', name, absent);
    return absent;
  };
  view.readFile = file => {
    const source = context.readFile(file);
    reads.read('source', file, source === null);
    // A file over the source size limit reads as null here and in the full pass alike.
    if (scoped && source === null && view.isIndexedFile?.(file) && !overSourceLimit?.(file)) {
      throw new Error(`Cannot read indexed constant alias source ${file}`);
    }
    return source;
  };
  if (context.getFileLines) view.getFileLines = file => {
    const lines = context.getFileLines!(file);
    reads.read('source', file, lines === null);
    return lines;
  };
  if (context.fileContains) view.fileContains = (file, text) => {
    const found = context.fileContains!(file, text);
    reads.read('source', file, !found);
    return found;
  };
  if (context.resolveImport) view.resolveImport = ref => resolveViaImport(ref, view);
  if (context.resolveModuleFile) view.resolveModuleFile = (source, file, language) => resolveImportPath(source, file, language, view);
  if (context.isDeclaredPackage) view.isDeclaredPackage = (source, file) => {
    const answer = context.isDeclaredPackage!(source, file, view);
    reads.read('declared-package', '', !answer);
    return answer;
  };
  if (context.isOutOfRepoImport) view.isOutOfRepoImport = (source, file, language) =>
    context.isOutOfRepoImport!(source, file, language, view);
  if (context.getWorkspacePackages) view.getWorkspacePackages = () => {
    const answer = context.getWorkspacePackages!(view.observeDependency);
    reads.read('workspace-set', '', answer === null);
    reads.read('source', 'pnpm-workspace.yaml');
    reads.read(INPUT_OPERATION_POSTING_KIND,
      inputOperationKey({ op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver' }), answer === null);
    return answer;
  };
  // The scan lists the declaration files through getDeclarationFiles, keyed by ('ambient',
  // 'declaration-files'), which any declaration file's edit, addition or deletion touches; it reads
  // each one's source through this view. The memo is per evaluator: later partitions replay the reads.
  const ambientView = { ...view, getAllFiles: context.getAllFiles };
  view.getWitnessedAmbientModuleScan = () => {
    reads.read('ambient', 'declaration-files');
    return ambientDeclarationFileIndex(ambientView);
  };
  return view;
}

/**
 * Collect raw links, including links to values that cannot yet reach a callable.
 * `overSourceLimit` names the indexed files whose source reads as null by design.
 */
export function createConstAliasEvaluator(
  context: ResolutionContext, capture: boolean, scoped = false, overSourceLimit?: (file: string) => boolean,
) {
  const reads = new SynthesisReads(CONST_ALIAS_BOUNDARY, CONST_ALIAS_PASS, capture);
  const view = capture ? trackedConstAliasContext(context, reads, scoped, overSourceLimit) : context;
  return (file: string, nodes: Iterable<Node>): ConstAliasFile => {
    const bindings: ConstAliasBinding[] = [];
    reads.inPartition(file, () => {
      for (const alias of nodes) {
        if (!isConstAliasCandidate(alias)) continue;
        const initializer = initializerOf(alias, view);
        const paths = initializer === null ? [] : aliasedPaths(initializer);
        if (paths.length === 0) continue;
        reads.read('graph-file', file);
        const links: Array<ConstAliasBinding['links'][number]> = [];
        for (const via of paths) {
          const target = aliasTarget(via, alias, view);
          if (target && target.id !== alias.id && (FN_KINDS.has(target.kind) || isValue(target))) {
            links.push({ target: target.id, value: isValue(target), via });
          }
        }
        if (links.length) bindings.push({ id: alias.id, line: alias.startLine, links });
      }
    });
    return { file, bindings, reads: reads.reads(file) };
  };
}

/** The least fixed point of alias reachability, also for cycles. */
export function liveConstAliases(
  files: Iterable<ConstAliasFile>, retained?: (target: string) => boolean,
): ReadonlySet<string> {
  const bindings = new Map<string, ConstAliasBinding>();
  for (const file of files) for (const binding of file.bindings) bindings.set(binding.id, binding);
  const reverse = new Map<string, string[]>();
  const live = new Set<string>();
  for (const { id, links } of bindings.values()) {
    for (const { target, value } of links) {
      if (!value || (!bindings.has(target) && retained?.(target))) live.add(id);
      if (!value || !bindings.has(target)) continue;
      let sources = reverse.get(target);
      if (!sources) reverse.set(target, sources = []);
      sources.push(id);
    }
  }
  for (const id of live) for (const source of reverse.get(id) ?? []) live.add(source);
  return live;
}

export function constAliasPartition(
  input: ConstAliasFile, live: (target: string) => boolean, capture = true,
): ConstAliasPartition {
  const { file, bindings } = input;
  const boundary = CONST_ALIAS_BOUNDARY;
  const pass = CONST_ALIAS_PASS;
  const reads = capture ? [...input.reads] : [];
  const proposals: SynthesisProposal[] = [];
  function read(lookupKind: string, lookupKey: string, empty = false): void {
    if (capture) reads.push({ boundary, pass, partition: file, lookupKind, lookupKey, empty });
  }
  for (const alias of bindings) {
    if (capture) read(CONST_ALIAS_INPUT, JSON.stringify(alias));
    read(CONST_ALIAS_LIVE, alias.id, !live(alias.id));
    for (const { target, value, via } of alias.links) {
      if (value) read(CONST_ALIAS_VALUE, target);
      if (value && !live(target)) continue;
      const edge: Edge = {
        source: alias.id, target, kind: 'calls', line: alias.line, provenance: 'heuristic',
        metadata: { synthesizedBy: 'const-alias', via, registeredAt: `${file}:${alias.line}` },
      };
      if (capture) read(CONST_ALIAS_PAIR, JSON.stringify([alias.id, target]));
      const ordinal = proposals.length;
      proposals.push({ pass, ordinal, edge, order: { partition: file, file, offset: 0, ordinal } });
    }
  }
  return { boundary, pass, partition: file, reads, proposals };
}

export async function constAliasEdges(
  queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield,
  capture?: (partition: ConstAliasPartition) => void,
): Promise<Edge[]> {
  const evaluate = createConstAliasEvaluator(ctx, capture !== undefined);
  const files: ConstAliasFile[] = [];
  let file: string | undefined;
  let candidates: Node[] = [];
  let scanned = 0;
  function finishFile(): void {
    if (file === undefined || !candidates.length) return;
    const input = evaluate(file, candidates);
    if (input.bindings.length || input.reads.length) files.push(input);
  }
  // The query interleaves both kinds by BINARY path, start line, then node ID.
  for (const alias of queries.iterateNodesByKindIn(ALIAS_KINDS, ALIAS_LANGUAGES)) {
    if ((++scanned & 255) === 0) {
      const pause = onYield();
      if (pause) await pause;
    }
    if (file !== alias.filePath) {
      finishFile();
      file = alias.filePath;
      candidates = [];
    }
    if (isConstAliasCandidate(alias)) candidates.push(alias);
  }
  finishFile();
  const live = liveConstAliases(files);
  const edges: Edge[] = [];
  for (const input of files) {
    const partition = constAliasPartition(input, target => live.has(target), capture !== undefined);
    capture?.(partition);
    for (const { edge } of partition.proposals) edges.push(edge);
  }
  if (capture) capture(constAliasReady());
  return edges;
}
