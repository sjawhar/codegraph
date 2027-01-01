/**
 * The captured QueryBuilder a synthesis pass reads through (INFRA-6812 R9, PR c3,
 * D6, design 3.1). While its SynthesisReads records reads, each QueryBuilder read
 * records the lookup keys a keyed selection touches when its answer can change
 * (replay-dependency-selection.ts putNode, replay-edge-arbitration.ts); a write, or
 * a read with no key, throws instead of being read unrecorded. While nothing
 * records reads, it is the QueryBuilder itself.
 *
 * Reads with no key of their own map conservatively to keys the selection already
 * touches (decision D: no new posting kind): a decorator read to every kind of its
 * language, a C/C++ include or failed-reference read to the source of each file it
 * names.
 */
import type { QueryBuilder } from '../db/queries';
import { EDGE_KINDS, NODE_KINDS } from '../types';
import type { SynthesisReads } from './synthesis-reads';

type Record3 = (kind: string, key: string, empty: boolean) => void;

/** A write: refused while reads are recorded. */
const WRITE = 'write';
/** A read with no key: refused while reads are recorded. */
const UNMAPPED = 'unmapped';

type QueryMember = keyof QueryBuilder;
type QueryCapture<M extends QueryMember> = QueryBuilder[M] extends (...args: infer A) => infer R
  ? ((record: Record3, args: A, answer: R) => void) | typeof WRITE | typeof UNMAPPED
  : typeof UNMAPPED;

const C_FAMILY = ['c', 'cpp'] as const;

/** The selection's `language-kind` key (replay-dependency-selection.ts putNode). */
const languageKind = (language: string, kind: string) => JSON.stringify([language, kind]);

/**
 * Each (endpoint, kind) an edge read covers. `answer` is undefined when the read
 * was narrowed (a provenance or a limit), so its answer does not show which keys
 * are empty: then none is recorded as empty.
 */
function edges(direction: 'outgoing' | 'incoming') {
  return (record: Record3, ids: Iterable<string>, kinds: readonly string[] | undefined,
    answer: readonly { source: string; target: string; kind: string }[] | undefined) => {
    const read = kinds && kinds.length > 0 ? kinds : EDGE_KINDS;
    const end = direction === 'outgoing' ? 'source' : 'target';
    for (const id of ids) {
      for (const kind of read) {
        record(direction, JSON.stringify([id, kind]), !!answer && !answer.some(edge => edge[end] === id && edge.kind === kind));
      }
    }
  };
}
const outgoing = edges('outgoing');
const incoming = edges('incoming');

function sources(record: Record3, files: Iterable<string>) {
  for (const file of files) record('source', file, false);
}

/**
 * One entry per public QueryBuilder member: a new member does not compile until it
 * names its keys or says it is a write or has no key.
 */
export const QUERY_CAPTURE: { readonly [M in QueryMember]: QueryCapture<M> } = {
  // Node reads, as the selection touches every changed node (putNode).
  getNodeById: (record, [id], answer) => record('node', id, answer == null),
  getNodesByIds: (record, [ids], answer) => {
    for (const id of ids) record('node', id, !answer.has(id));
  },
  getNodesByName: (record, [name], answer) => record('name', name, answer.length === 0),
  // The selection's lower-name key folds ASCII capitals only, as SQLite's lower().
  getNodesByLowerName: (record, [name], answer) =>
    record('lower-name', name.replace(/[A-Z]/g, letter => letter.toLowerCase()), answer.length === 0),
  getNodesByQualifiedNameExact: (record, [name], answer) => record('qualified', name, answer.length === 0),
  getNodesByKind: (record, [kind], answer) => record('node-kind', kind, answer.length === 0),
  iterateNodesByKind: (record, [kind]) => record('node-kind', kind, false),
  iterateNodesByKindIn: (record, [kind, languages]) => {
    for (const language of languages) {
      for (const one of typeof kind === 'string' ? [kind] : kind) record('language-kind', languageKind(language, one), false);
    }
  },
  // Decision D: a decorator is part of its node's row, so a changed one touches that
  // node's language-kind key; the read cannot know the kind, so it reads them all.
  iterateNodesByLanguageWithDecorator: (record, [language]) => {
    for (const kind of NODE_KINDS) record('language-kind', languageKind(language, kind), false);
  },
  // Its query reads functions only.
  hasDecoratedFunction: (record, [language], answer) => record('language-kind', languageKind(language, 'function'), !answer),
  // A signature is part of its node's row.
  getTopLevelSignaturesMentioning: (record, [kinds, languages], answer) => {
    for (const language of languages) for (const kind of kinds) record('language-kind', languageKind(language, kind), answer.length === 0);
  },
  getNodeNamesOfKinds: (record, [language, kinds], answer) => {
    for (const kind of kinds) record('language-kind', languageKind(language, kind), answer.length === 0);
  },
  getNodesByFile: (record, [file], answer) => record('graph-file', file, answer.length === 0),
  getNodesByFiles: (record, [files]) => {
    for (const file of files) record('graph-file', file, false);
  },
  getNodeIdentitiesByFile: (record, [file], answer) => record('graph-file', file, answer.length === 0),
  getExportedNodesByFile: (record, [file], answer) => record('graph-file', file, answer.length === 0),
  fileHasExportedNode: (record, [file], answer) => record('graph-file', file, !answer),
  getNodesByFileAndName: (record, [file, name], answer) => record('file-name', JSON.stringify([file, name]), answer.length === 0),
  // Edge reads, as arbitration touches each changed edge's endpoints by kind.
  getOutgoingEdges: (record, [id, kinds, provenance, limit], answer) =>
    outgoing(record, [id], kinds, provenance === undefined && limit === undefined ? answer : undefined),
  getIncomingEdges: (record, [id, kinds, limit], answer) =>
    incoming(record, [id], kinds, limit === undefined ? answer : undefined),
  getOutgoingEdgesFrom: (record, [ids, kinds], answer) => outgoing(record, ids, kinds, answer),
  getIncomingEdgesTo: (record, [ids, kinds], answer) => incoming(record, ids, kinds, answer),
  getIncomingEdgesExceptContains: (record, [id], answer) =>
    incoming(record, [id], EDGE_KINDS.filter(kind => kind !== 'contains'), answer),
  // A file's row changes with its text (source) or its presence (path-exists).
  getFileByPath: (record, [file], answer) => {
    record('source', file, answer == null);
    record('path-exists', file, answer == null);
  },
  // The indexed set, as getAllFiles on the context; a file record also changes with its file's text.
  getAllFiles: (record, _args, answer) => {
    record('source-order', '', false);
    sources(record, answer.map(file => file.path));
  },
  getAllFilePaths: (record) => record('source-order', '', false),
  getFilesInDirectory: (record) => record('source-order', '', false),
  // Decision D: whether a file is generated is read from its text.
  generatedPredicateFor: (record, [files]) => sources(record, files),
  getGeneratedPathsAmong: (record, [files]) => sources(record, files),
  // Decision D: each C/C++ file the include edges name, the C/C++ file set, and a
  // changed include node (as the context's getCppIncludeNodes).
  getCppIncludeEdges: (record, _args, answer) => {
    const files = new Set<string>();
    for (const edge of answer) files.add(edge.source).add(edge.target);
    sources(record, files);
    for (const language of C_FAMILY) {
      record('language-kind', languageKind(language, 'file'), false);
      record('language-kind', languageKind(language, 'import'), false);
    }
  },
  getCppIncludeNodes: (record, _args, answer) => {
    for (const language of C_FAMILY) {
      record('language-kind', languageKind(language, 'import'), !answer.some(node => node.language === language));
    }
  },
  // Decision D: a file's failed references change with its text.
  iterateFailedCppTypeReferences: (record, [files]) => sources(record, files),

  // Reads with no key a selection touches: refused while reads are recorded.
  aggregateModuleGraph: UNMAPPED,
  ambientDeclarationPredicateFor: UNMAPPED,
  countGeneratedFiles: UNMAPPED,
  countIncomingEdges: UNMAPPED,
  countOutgoingEdges: UNMAPPED,
  findEdgesBetweenNodes: UNMAPPED,
  findNodesByExactName: UNMAPPED,
  findNodesByNameSubstring: UNMAPPED,
  findObjectMembers: UNMAPPED,
  findObjectMembersHoldingTwo: UNMAPPED,
  getAllMetadata: UNMAPPED,
  getAllNodeNames: UNMAPPED,
  getAllNodes: UNMAPPED,
  getAmbientDeclarationPathsAmong: UNMAPPED,
  getAmbiguousReferencedNames: UNMAPPED,
  getCobolFilesByStem: UNMAPPED,
  getCobolIncludesByMember: UNMAPPED,
  getCrossFileDependencyPairs: UNMAPPED,
  getCrossFileIncomingEdgesWithTarget: UNMAPPED,
  getDependencyFilePaths: UNMAPPED,
  getDependentFilePaths: UNMAPPED,
  getDeprioritizedPathMatcher: UNMAPPED,
  getDeprioritizedPathSnapshot: UNMAPPED,
  getDistinctFileLanguages: UNMAPPED,
  getDistinctNodeNames: UNMAPPED,
  getDominantFile: UNMAPPED,
  getEdgesWithTypeFrom: UNMAPPED,
  getExploreMissDiagnostics: UNMAPPED,
  getFailedCallsByTail: UNMAPPED,
  getFailedFolderImports: UNMAPPED,
  getFailedModuleKeys: UNMAPPED,
  getFailedPythonAttrRefKeys: UNMAPPED,
  getFailedReferencesByNames: UNMAPPED,
  getFailedReferencesByTail: UNMAPPED,
  getFailedReferencesThrough: UNMAPPED,
  getFailedScopedImports: UNMAPPED,
  getFileDependentCounts: UNMAPPED,
  getFileImportPairs: UNMAPPED,
  getFileNodes: UNMAPPED,
  getFileNodesByNamePrefix: UNMAPPED,
  getFilePathsOfLanguage: UNMAPPED,
  getFileReachCounts: UNMAPPED,
  getFilesIndexedSince: UNMAPPED,
  getFilesWithEdgesInto: UNMAPPED,
  getFilesWithoutNodesOrWithErrors: UNMAPPED,
  getImportBindingsResolvedElsewhere: UNMAPPED,
  getImportNodesByNames: UNMAPPED,
  getImportTargetsFromFile: UNMAPPED,
  getImportsInto: UNMAPPED,
  getIndexRevision: UNMAPPED,
  getLanguagesWithExports: UNMAPPED,
  getLastIndexedAt: UNMAPPED,
  getMaxEdgeId: UNMAPPED,
  getMetadata: UNMAPPED,
  getModuleImportsIntoDeclarationFiles: UNMAPPED,
  getModuleImportsNamed: UNMAPPED,
  getModuleImportsUnder: UNMAPPED,
  getNamesForSegment: UNMAPPED,
  getNodeAndEdgeCount: UNMAPPED,
  getNodeNamePairsByFiles: UNMAPPED,
  getNodeNamesByFiles: UNMAPPED,
  getNodesByNamePrefix: UNMAPPED,
  getNodesOfKindInNameRange: UNMAPPED,
  getNodesOfKindInPathRange: UNMAPPED,
  getOutgoingEdgesToKinds: UNMAPPED,
  getParsedFileCounts: UNMAPPED,
  getPhpDocumentRootIncludes: UNMAPPED,
  getProjectNameTokens: UNMAPPED,
  getPythonFilesWithEdgesInto: UNMAPPED,
  getPythonImporterClosure: UNMAPPED,
  getReExportStatementsByFiles: UNMAPPED,
  getResolutionEdgesBySourceLanguage: UNMAPPED,
  getResolutionEdgesByTargetName: UNMAPPED,
  getResolutionEdgesFromFiles: UNMAPPED,
  getResolutionEdgesInto: UNMAPPED,
  getResolutionEdgesThrough: UNMAPPED,
  getResolutionEdgesTouchingFiles: UNMAPPED,
  getResolvedNavigations: UNMAPPED,
  getRetryableFailedImports: UNMAPPED,
  getRetryableFailedReferences: UNMAPPED,
  getRouteEdgesMovedBy: UNMAPPED,
  getRoutingManifest: UNMAPPED,
  getSegmentCoOccurrence: UNMAPPED,
  getSegmentNameCounts: UNMAPPED,
  getStaleFiles: UNMAPPED,
  getStats: UNMAPPED,
  getTopCallingFiles: UNMAPPED,
  getTopDependedOn: UNMAPPED,
  getTopRouteFile: UNMAPPED,
  getUnreferencedNodes: UNMAPPED,
  getUnresolvedByName: UNMAPPED,
  getUnresolvedNamesAmong: UNMAPPED,
  getUnresolvedReferenceNamesFrom: UNMAPPED,
  getUnresolvedReferenceSourcesNamed: UNMAPPED,
  getUnresolvedReferences: UNMAPPED,
  getUnresolvedReferencesBatch: UNMAPPED,
  getUnresolvedReferencesBatchAfter: UNMAPPED,
  getUnresolvedReferencesByFiles: UNMAPPED,
  getUnresolvedReferencesByIds: UNMAPPED,
  getUnresolvedReferencesCount: UNMAPPED,
  getUnresolvedReferencesFrom: UNMAPPED,
  // goImplements only (not a registry pass; settled by go-implements-synthesis.ts
  // with its own go-implements-unresolved-extends reads).
  getUnresolvedReferencesFromNodes: UNMAPPED,
  getUnresolvedReferencesInFile: UNMAPPED,
  getUnresolvedSupertypeSourcesAmong: UNMAPPED,
  getUnseenNames: UNMAPPED,
  hasFilesOfLanguage: UNMAPPED,
  hasFilesUnder: UNMAPPED,
  hasIndexedFiles: UNMAPPED,
  hasPythonFilesUnder: UNMAPPED,
  hasSynthesizedEdgesTouchingFile: UNMAPPED,
  isNameSegmentVocabEmpty: UNMAPPED,
  iterateNodeNames: UNMAPPED,
  parameterFlows: UNMAPPED,
  searchNodes: UNMAPPED,
  wasSynthesisInput: UNMAPPED,

  // Writes: a synthesis pass proposes edges; it never writes the graph.
  clear: WRITE,
  clearCache: WRITE,
  clearNameSegmentVocab: WRITE,
  clearUnresolvedReferences: WRITE,
  deleteEdgesByIds: WRITE,
  deleteEdgesBySource: WRITE,
  deleteFile: WRITE,
  deleteNode: WRITE,
  deleteNodesByFile: WRITE,
  deleteReferencesByRowIds: WRITE,
  deleteResolvedReferences: WRITE,
  deleteSpecificResolvedReferences: WRITE,
  deleteUnresolvedByNode: WRITE,
  insertEdge: WRITE,
  insertEdges: WRITE,
  insertNameSegmentsBatch: WRITE,
  insertNode: WRITE,
  insertNodes: WRITE,
  insertUnresolvedRef: WRITE,
  insertUnresolvedRefsBatch: WRITE,
  markReferencesFailed: WRITE,
  markReferencesFailedByRowIds: WRITE,
  pruneNameSegmentVocab: WRITE,
  rebind: WRITE,
  reopenFailedReferences: WRITE,
  replaceResolutionEdgesWithUnresolvedRefs: WRITE,
  replaceSynthesisInputs: WRITE,
  requeueFailedReferencesBinding: WRITE,
  requeueFailedReferencesByLanguage: WRITE,
  runInTransaction: WRITE,
  setDeprioritizedPathMatcher: WRITE,
  setMetadata: WRITE,
  setProjectNameTokens: WRITE,
  storeFileBundle: WRITE,
  updateNode: WRITE,
  upsertFile: WRITE,
};

/** The error a refused QueryBuilder member throws while reads are recorded. */
export class UncapturedQueryError extends Error {
  constructor(readonly member: string, readonly reason: 'write' | 'unmapped') {
    super(reason === 'write'
      ? `QueryBuilder.${member} writes the graph; a synthesis pass may not call it while reads are recorded`
      : `QueryBuilder.${member} has no synthesis read key (resolution/synthesis-queries.ts QUERY_CAPTURE)`);
    this.name = 'UncapturedQueryError';
  }
}

type Mapping = ((record: Record3, args: unknown[], answer: unknown) => void) | typeof WRITE | typeof UNMAPPED;
/** Looked up by the member name a pass reached at run time, which may be one no entry names. */
const MAPPINGS: Readonly<Record<string, Mapping | undefined>> = QUERY_CAPTURE as unknown as Readonly<Record<string, Mapping | undefined>>;

/** A one-shot iterator argument is read twice (by the query and by its keys), so it is held as an array. */
function heldArgument(arg: unknown): unknown {
  const oneShot = arg !== null && typeof arg === 'object' && Symbol.iterator in arg && 'next' in arg && typeof arg.next === 'function';
  return oneShot ? Array.from(arg as Iterable<unknown>) : arg;
}

function accessorOf(target: object, member: string): PropertyDescriptor | undefined {
  for (let owner: object | null = target; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, member);
    if (descriptor) return descriptor.get ? descriptor : undefined;
  }
  return undefined;
}

/**
 * The QueryBuilder a pass reads through `reads`. Whether reads are recorded is
 * decided at each call, so a member taken outside a partition and called inside
 * one is still recorded.
 */
export function captureQueries(queries: QueryBuilder, reads: SynthesisReads): QueryBuilder {
  const record: Record3 = (kind, key, empty) => reads.read(kind, key, empty);
  const members = new Map<string, unknown>();
  return new Proxy(queries, {
    get(target, member) {
      if (typeof member !== 'string') return Reflect.get(target, member, target);
      if (accessorOf(target, member)) {
        if (reads.recording) throw new UncapturedQueryError(member, MAPPINGS[member] === WRITE ? 'write' : 'unmapped');
        return Reflect.get(target, member, target);
      }
      const value: unknown = Reflect.get(target, member, target);
      if (typeof value !== 'function') return value;
      let method = members.get(member);
      if (!method) {
        const mapping = MAPPINGS[member];
        method = (...args: unknown[]) => {
          if (!reads.recording) return value.apply(target, args);
          if (typeof mapping !== 'function') throw new UncapturedQueryError(member, mapping === WRITE ? 'write' : 'unmapped');
          const held = args.map(heldArgument);
          const answer: unknown = value.apply(target, held);
          mapping(record, held, answer);
          return answer;
        };
        members.set(member, method);
      }
      return method;
    },
  });
}
