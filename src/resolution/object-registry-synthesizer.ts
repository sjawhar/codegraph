import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { DerivedRead } from '../shared/resolution-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import type { Edge, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { stripCommentsForRegex } from './strip-comments';
import { enclosingFn, makeLineAt } from './synth-utils';
import { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

export const OBJECT_REGISTRY_PASS = 'registryEdges';
export const OBJECT_REGISTRY_BOUNDARY = 'callback-object-registry';
export const OBJECT_REGISTRY_PAIR = 'proposal-pair';
export const OBJECT_REGISTRY_RECEIPT = {
  boundary: OBJECT_REGISTRY_BOUNDARY, pass: OBJECT_REGISTRY_PASS,
  partition: '', lookupKind: 'format', lookupKey: '1', empty: false,
} as const satisfies DerivedRead;

export interface ObjectRegistryPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

// A file assigns `this.commands = { [Cmd.ADD]: AddObjectCommand, ... }`, then
// dispatches with `new this.commands[command](args).execute()`. Link the function
// containing that call to each registered handler's callable entry.
// Start a scan at the beginning of an identifier to avoid retrying a greedy
// match at every later character. nextRegistryDispatch handles a resume in the
// middle of an identifier, e.g. after a dispatch whose match ends at `.m`.
const REGISTRY_NAME_START = String.raw`(?:(?<![A-Za-z_$])(?<![A-Za-z_$][\w$]+)|(?=this\.))`;
const REGISTRY_ASSIGN_RE = new RegExp(
  String.raw`(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)|${REGISTRY_NAME_START}((?:this\.)?[A-Za-z_$][\w$]*))\s*=\s*\{`,
  'g',
);
const REGISTRY_DISPATCH_SRC = String.raw`(?:\bnew\s+)?((?:this\.)?[A-Za-z_$][\w$]*)\s*\[\s*([A-Za-z_$][\w$.]*)\s*\]\s*(?:\(|\.[A-Za-z_$])`;
const REGISTRY_DISPATCH_AT = new RegExp(REGISTRY_DISPATCH_SRC, 'y');
// `\bnew` can follow a `$` inside an identifier run, hence the extra `(?<!\w)` start.
const REGISTRY_DISPATCH_RE = new RegExp(String.raw`(?:(?<!\w)|${REGISTRY_NAME_START})${REGISTRY_DISPATCH_SRC}`, 'g');
const IDENT_RUN_CHAR = /[\w$]/;
const REGISTRY_MIN_ENTRIES = 2;
const REGISTRY_FANOUT_CAP = 40;
const REGISTRY_CLASS_ENTRY: Readonly<Record<string, true>> = {
  execute: true, run: true, handle: true, perform: true, process: true, call: true, apply: true, dispatch: true,
};
const REGISTRY_JS_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

export function isObjectRegistryFile(file: string): boolean {
  return REGISTRY_JS_EXT.test(file);
}

/** The first dispatch at or after `from`, as in an unguarded global regex scan. */
function nextRegistryDispatch(src: string, from: number): RegExpExecArray | null {
  let at = from;
  if (at > 0 && at < src.length && IDENT_RUN_CHAR.test(src[at - 1]!) && IDENT_RUN_CHAR.test(src[at]!)) {
    for (; at < src.length && IDENT_RUN_CHAR.test(src[at]!); at++) {
      REGISTRY_DISPATCH_AT.lastIndex = at;
      const match = REGISTRY_DISPATCH_AT.exec(src);
      if (match) return match;
    }
  }
  REGISTRY_DISPATCH_RE.lastIndex = at;
  return REGISTRY_DISPATCH_RE.exec(src);
}

/** Return the brace-balanced body of the literal, given its opening brace. */
function braceBody(src: string, openIdx: number): string | null {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(openIdx + 1, i);
  }
  return null;
}

/** Top-level `key: Identifier` values in source order, without nested pairs. */
function registryEntryNames(body: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      segments.push(body.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(body.slice(start));
  const names = new Set<string>();
  for (const segment of segments) {
    const match = /^\s*(?:\[[^\]]+\]|['"]?[\w$]+['"]?)\s*:\s*([A-Za-z_$][\w$]*)\s*$/.exec(segment);
    if (match && match[1]!.length >= 3) names.add(match[1]!);
  }
  return [...names];
}

/** Resolve a function value or a class's callable entry, preferring the chained method. */
function resolveRegistryHandler(ctx: ResolutionContext, name: string, wantedMethod: string): Node | null {
  const candidates = ctx.getNodesByName(name);
  const fn = candidates.find(n => n.kind === 'function');
  if (fn) return fn;
  const cls = candidates.find(n => n.kind === 'class' || n.kind === 'struct');
  if (cls) {
    const methods = ctx.getNodesInFile(cls.filePath)
      .filter(n => n.kind === 'method' && n.startLine >= cls.startLine && n.startLine <= (cls.endLine ?? cls.startLine));
    return (wantedMethod && methods.find(m => m.name === wantedMethod)) ||
      methods.find(m => Object.hasOwn(REGISTRY_CLASS_ENTRY, m.name)) || methods.find(m => m.name === 'constructor') || cls;
  }
  return candidates.find(n => n.kind === 'method') ?? null;
}

function evaluateObjectRegistryFile(ctx: ResolutionContext, file: string, reads?: SynthesisReads): Edge[] {
  const content = ctx.readFile(file);
  if (!content || !/[\w$]\s*\[\s*[A-Za-z_$]/.test(content)) return [];
  // Minified bundles have many computed calls and single-letter object literals.
  const lines = (content.match(/\n/g)?.length ?? 0) + 1;
  if (content.length / lines > 200) return [];
  const safe = stripCommentsForRegex(content, /\.(?:jsx?|mjs|cjs)$/.test(file) ? 'javascript' : 'typescript');
  const lineOf = makeLineAt(safe, 1);
  // A field initializer `commands = {...}` also serves `this.commands[key]()`.
  const thisPrefix = /^this\./;
  const dispatches: Array<{ ref: string; line: number; wantedMethod: string }> = [];
  const refs = new Set<string>();
  for (let match = nextRegistryDispatch(safe, 0); match; match = nextRegistryDispatch(safe, match.index + match[0].length)) {
    const window = safe.slice(match.index, match.index + 160);
    const chained = /\]\s*\([^)]*\)\s*\.\s*([A-Za-z_$][\w$]*)/.exec(window) || /\]\s*\.\s*([A-Za-z_$][\w$]*)/.exec(window);
    const method = chained?.[1] ?? '';
    const ref = match[1]!.replace(thisPrefix, '');
    refs.add(ref);
    dispatches.push({ ref, line: lineOf(match.index), wantedMethod: Object.hasOwn(REGISTRY_CLASS_ENTRY, method) ? method : '' });
  }
  if (!dispatches.length) return [];

  REGISTRY_ASSIGN_RE.lastIndex = 0;
  const registries = new Map<string, { names: string[]; line: number }>();
  let assignment: RegExpExecArray | null;
  while ((assignment = REGISTRY_ASSIGN_RE.exec(safe))) {
    const lhs = (assignment[1] ?? assignment[2]!).replace(thisPrefix, '');
    if (!refs.has(lhs) || registries.has(lhs)) continue;
    const body = braceBody(safe, assignment.index + assignment[0].length - 1);
    if (!body) continue;
    const names = registryEntryNames(body);
    if (names.length >= REGISTRY_MIN_ENTRIES) registries.set(lhs, { names, line: lineOf(assignment.index) });
  }
  if (!registries.size) return [];

  const nodesInFile = ctx.getNodesInFile(file);
  const edges: Edge[] = [];
  // A dispatcher belongs to this file, so every repeat of its pair is here too.
  const seen = new Set<string>();
  const handlers = new Map<string, Node | null>();
  for (const dispatch of dispatches) {
    const registry = registries.get(dispatch.ref);
    if (!registry) continue;
    const source = enclosingFn(nodesInFile, dispatch.line);
    if (!source) continue;
    let added = 0;
    for (const name of registry.names) {
      // Count only new pairs. A later dispatch can reach names beyond the
      // first cap because it skips pairs earlier dispatches already emitted.
      if (added >= REGISTRY_FANOUT_CAP) break;
      const handlerKey = `${dispatch.wantedMethod}/${name}`;
      let target = handlers.get(handlerKey);
      if (target === undefined) {
        target = resolveRegistryHandler(ctx, name, dispatch.wantedMethod);
        handlers.set(handlerKey, target);
        if (!target) reads?.read('name', name, true);
      }
      if (!target || target.id === source.id) continue;
      const pair = `${source.id}>${target.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        source: source.id,
        target: target.id,
        kind: 'calls',
        line: dispatch.line,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'object-registry', via: name, registeredAt: `${file}:${registry.line}` },
      });
      added++;
    }
  }
  return edges;
}

/** Capture every lookup that can affect this file's ordered proposal stream. */
export function objectRegistryFile(ctx: ResolutionContext, file: string): ObjectRegistryPartition {
  const reads = new SynthesisReads(OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS);
  const proposals = reads.inPartition(file, () => evaluateObjectRegistryFile(reads.context(ctx), file, reads)
    .map((edge, ordinal): SynthesisProposal => {
      reads.read(OBJECT_REGISTRY_PAIR, JSON.stringify([edge.source, edge.target]));
      return { pass: OBJECT_REGISTRY_PASS, ordinal, edge, order: { partition: file, file, offset: 0, ordinal } };
    }));
  return { boundary: OBJECT_REGISTRY_BOUNDARY, pass: OBJECT_REGISTRY_PASS, partition: file, reads: reads.reads(file), proposals };
}

/** Full pass. getAllFiles is in SQLite BINARY path order, followed by each file's emission order. */
export async function objectRegistryEdges(
  ctx: ResolutionContext, onYield: MaybeYield, capture?: (partition: ObjectRegistryPartition) => void,
): Promise<Edge[]> {
  let scanned = 0;
  const edges: Edge[] = [];
  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 15) === 0) {
      const pause = onYield();
      if (pause) await pause;
    }
    if (!isObjectRegistryFile(file)) continue;
    if (capture) {
      const partition = objectRegistryFile(ctx, file);
      capture(partition);
      for (const { edge } of partition.proposals) edges.push(edge);
    } else {
      for (const edge of evaluateObjectRegistryFile(ctx, file)) edges.push(edge);
    }
  }
  capture?.({
    boundary: OBJECT_REGISTRY_BOUNDARY, pass: OBJECT_REGISTRY_PASS, partition: OBJECT_REGISTRY_RECEIPT.partition,
    reads: [OBJECT_REGISTRY_RECEIPT], proposals: [],
  });
  return edges;
}
