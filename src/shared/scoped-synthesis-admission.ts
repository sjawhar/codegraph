import { aliasedPaths } from '../resolution/const-alias-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { routePathForFile } from '../resolution/frameworks/expo-router';
import { GOFRAME_ROUTE_MARKER } from '../resolution/frameworks/goframe';
import { nextRouteForFile } from '../resolution/frameworks/nextjs';
import { hasTestRequestPattern, isTestRequestFile } from '../resolution/tier-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';

export const SYNTHESIS_ADMISSION_BOUNDARY = 'callback-admission-v1';
const COMPLETE = 'complete';
const CANDIDATE = 'candidate-file';

export const GIN_DISPATCH_RE = /\.handlers\s*\[[^\]]*\]\s*\(/;
export const LARAVEL_PHP_EXT = /\.php$/;
export const LARAVEL_EVENT_DISPATCH = 'event(';
export const SIDEKIQ_RB_EXT = /\.rb$/;
export const SIDEKIQ_DISPATCH_GATE = /\.perform_(?:async|in|at)\b/;

const STORE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|vue)$/;
const SOURCE_WITNESSES = {
  // A registrar's raw body must match registrarField before its incoming calls are read.
  fieldEdges: (_file: string, source: string | null) => source === null || /this\.\w+\.(?:add|push|set)\(/.test(source),
  // Both the wrapper and markup paths pass this raw source gate before looking up children.
  jsxEdges: (_file: string, source: string | null) => source === null || source.includes('</') ||
    source.includes('/>') || /\b(?:styled|memo|forwardRef)\s*\(\s*[A-Z]/.test(source),
  // objectRegistryEdges requires computed access in raw source and an assignment in comment-stripped source.
  registryEdges: (file: string, source: string | null) => /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file) &&
    (source === null || (source.includes('=') && source.includes('{') && /[\w$]\s*\[\s*[A-Za-z_$]/.test(source))),
  piniaEdges: (file: string, source: string | null) => STORE_FILE.test(file) &&
    (source === null || /\b(?:export\s+)?const\s+\w+\s*=\s*defineStore\s*\(/.test(source)),
  vuexEdges: (file: string, source: string | null) => STORE_FILE.test(file) &&
    (source === null || source.includes('dispatch(') || source.includes('commit(')),
  celeryEdges: (file: string, source: string | null) => file.endsWith('.py') &&
    (source === null || source.includes('.delay(') || source.includes('.apply_async(')),
  sidekiqEdges: (file: string, source: string | null) => SIDEKIQ_RB_EXT.test(file) &&
    (source === null || SIDEKIQ_DISPATCH_GATE.test(source)),
  angularTemplateEdges: (file: string, source: string | null) => /\.[cm]?ts$/.test(file) &&
    (source === null || source.includes('@Component')),
  testRequestEdges: (file: string, source: string | null) =>
    source === null ? isTestRequestFile(file) : hasTestRequestPattern(file, source),
  // Both listener mechanisms need a site that passes the dispatcher's source gate.
  laravelEdges: (file: string, source: string | null) =>
    LARAVEL_PHP_EXT.test(file) && (source === null || source.includes(LARAVEL_EVENT_DISPATCH)),
};
const SOURCE_PASSES = Object.keys(SOURCE_WITNESSES) as (keyof typeof SOURCE_WITNESSES)[];
const FILE_PASSES = ['pascalEdges', 'rnEventEdgesList'] as const;
const GRAPH_PASSES = [
  'closureCollEdges', 'renderEdges', 'ifaceEdges', 'fabricNativeEdges', 'rnXPlatEdges',
  'thunkEdges', 'constAliasEdges', 'rtkEdges', 'expoRouterReturnEdges', 'nextLinkEdges', 'nextProxyEdges',
  'reactRouterLinkEdges', 'tanstackLinkEdges', 'vueRouterLinkEdges',
  'goGrpcEdges', 'ginEdges', 'goframeEdges', 'goFuncFieldEdges',
] as const;
const PASSES = [...SOURCE_PASSES, ...FILE_PASSES, ...GRAPH_PASSES];

type AdmissionPass = (typeof PASSES)[number];
type FileNodes = Pick<ResolutionContext, 'getNodesInFile'>;
type FileInputs = FileNodes & Pick<ResolutionContext, 'readFile'>;

const ALIAS_LANGUAGE = /^(?:typescript|javascript|tsx|jsx)$/;
const RN_NATIVE_LANGUAGE = /^(?:java|kotlin|objc|cpp)$/;

function mayDeclareAlias(node: Node): boolean {
  if ((node.kind !== 'constant' && node.kind !== 'variable') || !ALIAS_LANGUAGE.test(node.language) ||
      node.qualifiedName !== node.name || !node.signature?.startsWith('= ')) return false;
  const initializer = node.signature.slice(2);
  // The evaluator can reopen a truncated initializer. Complete signatures use its own path parser.
  return initializer.endsWith('...') || aliasedPaths(initializer).length > 0;
}

function addGraphWitnesses(node: Node, result: Set<AdmissionPass>): void {
  if ((node.kind === 'method' || node.kind === 'function') && (node.language === 'swift' || node.language === 'kotlin')) {
    result.add('closureCollEdges');
  }
  if (node.kind === 'method') {
    // The base method is needed for both a direct override and a Go promotion.
    result.add('ifaceEdges');
    if (node.name === 'render') result.add('renderEdges');
    if (RN_NATIVE_LANGUAGE.test(node.language)) result.add('rnXPlatEdges');
  }
  if (node.kind === 'struct' && node.language === 'go') {
    // gRPC has to start at an Unimplemented*Server struct. Function-field dispatch
    // first needs a Go struct to declare the field, even if an alias supplies its type.
    if (/^Unimplemented.*Server$/.test(node.name)) result.add('goGrpcEdges');
    result.add('goFuncFieldEdges');
  }
  if (node.kind === 'component' && node.id.startsWith('fabric-component:')) result.add('fabricNativeEdges');
  if (node.kind === 'constant' && node.signature && /create(?:Async)?Thunk/.test(node.signature)) result.add('thunkEdges');
  if (node.kind === 'function' && node.signature === '= RTK Query generated hook') result.add('rtkEdges');
  if (mayDeclareAlias(node)) result.add('constAliasEdges');
  if (node.kind !== 'route') return;
  if (node.language === 'go') {
    const marker = node.qualifiedName.indexOf(GOFRAME_ROUTE_MARKER);
    if (marker >= 0 && marker + GOFRAME_ROUTE_MARKER.length < node.qualifiedName.length) result.add('goframeEdges');
  }

  // Every navigation proposal requires a graph route that can enter its route table.
  if (routePathForFile(node.filePath) === node.name) result.add('expoRouterReturnEdges');
  const next = nextRouteForFile(node.filePath);
  if (next?.kind === 'page' && next.path === node.name) {
    result.add('nextLinkEdges');
    result.add('nextProxyEdges');
  } else if (next && next.kind !== 'page' && node.name.endsWith(` ${next.path}`)) {
    result.add('nextProxyEdges');
  }
  if ((node.language === 'tsx' || node.language === 'jsx') && node.name.startsWith('/') && !node.name.endsWith('*')) {
    result.add('reactRouterLinkEdges');
  }
  if (node.id.endsWith(':tanstack')) result.add('tanstackLinkEdges');
  if (node.name.startsWith('/') && (node.language === 'vue' || node.id.endsWith(':vue'))) result.add('vueRouterLinkEdges');
}

/** Each member has a necessary input even if all of its target lookups currently miss. */
function fileWitnesses(context: FileNodes, file: string, source: string | null): Set<AdmissionPass> {
  const result = new Set<AdmissionPass>();
  for (const pass of SOURCE_PASSES) if (SOURCE_WITNESSES[pass](file, source)) result.add(pass);
  // Pascal starts at form files, and the RN event join needs a native dispatcher.
  if (/\.(?:dfm|fmx)$/i.test(file)) result.add('pascalEdges');
  if (/\.(?:m|mm|swift|java|kt)$/.test(file)) result.add('rnEventEdgesList');
  // Gin finds dispatchers only in Go methods whose raw body invokes `.handlers[...]`.
  const mayDispatchGin = source === null || GIN_DISPATCH_RE.test(source);
  for (const node of context.getNodesInFile(file)) {
    addGraphWitnesses(node, result);
    if (mayDispatchGin && node.kind === 'method' && node.language === 'go') result.add('ginEdges');
  }
  return result;
}

function read(pass: AdmissionPass, lookupKind: string, partition: string): DerivedRead {
  return { boundary: SYNTHESIS_ADMISSION_BOUNDARY, pass, lookupKind, lookupKey: '', partition, empty: false };
}

/** Call observeFile for every indexed file, then take the complete receipt. */
export function createSynthesisAdmissionCapture(context: FileNodes): {
  observeFile(file: string, source: string | null): void;
  reads(): DerivedRead[];
} {
  const members: DerivedRead[] = [];
  return {
    observeFile(file, source) {
      for (const pass of fileWitnesses(context, file, source)) members.push(read(pass, CANDIDATE, file));
    },
    reads() {
      // A sealed older base with no rows for this boundary cannot prove an empty domain.
      return [...PASSES.map(pass => read(pass, COMPLETE, '')), ...members];
    },
  };
}

export async function captureSynthesisAdmission(
  context: FileInputs & Pick<ResolutionContext, 'getAllFiles'>, onYield: MaybeYield,
): Promise<DerivedRead[]> {
  const capture = createSynthesisAdmissionCapture(context);
  for (const file of context.getAllFiles()) {
    capture.observeFile(file, context.readFile(file));
    await onYield();
  }
  return capture.reads();
}

export interface ScopedSynthesisAdmissionInput {
  context: FileInputs;
  priorReads: ScopedSynthesisInput['prior'];
  /** All paths with a source, indexed membership, or graph-node change since the effective predecessor. */
  changedFiles: Iterable<string>;
  activePasses: ReadonlySet<string>;
  /** Keyed equivalent of the live context's getAllFiles membership. */
  isIndexedFile(file: string): boolean;
  onYield: MaybeYield;
}

export interface ScopedSynthesisAdmission {
  settledPasses: string[];
  /** Changes for every captured slot, including slots gated off by the registry in both views. */
  derivedPartitions: DerivedPartitionUpdate[];
}

/** A pass with no candidate in either view has no prior proposal to withdraw and no new one to add. */
export async function planScopedSynthesisAdmission(input: ScopedSynthesisAdmissionInput): Promise<ScopedSynthesisAdmission> {
  const { context, priorReads } = input;
  const boundary = SYNTHESIS_ADMISSION_BOUNDARY;
  const captured: AdmissionPass[] = [];
  const priorCandidates = new Set<AdmissionPass>();
  const nextDirtyCandidates = new Set<AdmissionPass>();
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  for (const pass of PASSES) {
    // These are keyed existence seeks. Stop at the first effective member.
    const marker = first(priorReads.byLookup(boundary, pass, COMPLETE, ''));
    if (!marker || marker.partition !== '' || marker.empty) continue;
    captured.push(pass);
    if (first(priorReads.byLookup(boundary, pass, CANDIDATE, ''))) priorCandidates.add(pass);
  }
  if (!captured.length) return { settledPasses: [], derivedPartitions };

  for (const file of new Set(input.changedFiles)) {
    const next = input.isIndexedFile(file) ? fileWitnesses(context, file, context.readFile(file)) : undefined;
    for (const pass of captured) {
      const now = next?.has(pass) ?? false;
      if (now) nextDirtyCandidates.add(pass);
      const before = priorCandidates.has(pass) && first(priorReads.byPartition(boundary, pass, file)) !== undefined;
      if (before === now) continue;
      derivedPartitions.push({ boundary, pass, partition: file, reads: now ? [read(pass, CANDIDATE, file)] : [] });
    }
    await input.onYield();
  }
  const settledPasses = captured.filter(pass => input.activePasses.has(pass) &&
    !priorCandidates.has(pass) && !nextDirtyCandidates.has(pass));
  return { settledPasses, derivedPartitions };
}

function first(reads: Iterable<DerivedRead>): DerivedRead | undefined {
  for (const entry of reads) return entry;
  return undefined;
}
