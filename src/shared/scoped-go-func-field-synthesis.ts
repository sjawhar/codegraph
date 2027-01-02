import { posix } from 'node:path';
import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import { GoFuncFieldInputs, type GoFuncFieldCapture, type GoFuncFieldInputKind } from '../resolution/go-func-field-inputs';
import {
  createGoFuncFieldEvaluator, evaluateGoFuncFieldChannel, firstGoFuncFieldAttempts, GO_FUNC_FIELD_PASS,
  type GoFuncFieldAttempt, type GoFuncFieldEvaluator, type GoFuncFieldFact, type GoFuncFieldFile,
} from '../resolution/go-func-field-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Edge, Node } from '../types';
import type { DerivedRead } from './resolution-dependencies';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import { compareSynthesisProposalOrders, type SynthesisProposal, type SynthesisProposalReplacement } from './synthesis-proposals';

const RECEIPT = 'go-func-field-scope';
const SCOPE_VERSION = 2;
const FILE = 'go-func-field-file';
const DIRECTORY = 'go-func-field-directory';
const TYPE = 'go-func-field-type';
const LITERAL = 'go-func-field-literal';
const SELECTOR = 'go-func-field-selector';
const CHANNEL = 'go-func-field-channel';
const PACKAGE = 'go-func-field-package';
const PASS = GO_FUNC_FIELD_PASS;
const DATA = 'data';
const FIELD_NAME = 'field-name';
const SELECTOR_NAME = 'selector-name';
const GO_FILE_DIRECTORY = 'go-directory';
const FACT_CHANNEL = 'channel';
const COPIED_CHANNEL = 'copied-channel';
const PAIR = 'proposal-pair';
const PACKAGE_READ = 'go-package-resolution';
const GO_MODULE_LAYOUT = 'go-module-layout';
const SITE_BOUNDARIES = [LITERAL, SELECTOR] as const;
const PRODUCER_BOUNDARIES = [TYPE, ...SITE_BOUNDARIES] as const;
const PROBE_ADDRESSES: Partial<Record<GoFuncFieldInputKind, string>> = {
  source: 'source', scope: 'source', imports: 'source', name: 'name', node: 'node', fileNodes: 'graph-file',
  calls: 'outgoing', functionValues: 'outgoing', members: 'outgoing', instances: 'incoming',
};
const ADJACENCY: Partial<Record<GoFuncFieldInputKind, string>> = {
  calls: 'calls', functionValues: 'references', members: 'contains', instances: 'instantiates',
};

type PriorReads = ScopedSynthesisInput['prior'];
type RegistryUpdates = Array<{ source: string; target: string; pass: string; proposals: readonly SynthesisProposal[] }>;
type IndexedFile = GoFuncFieldFile & { indexed: boolean };

function goFileDirectory(file: string): string {
  return posix.dirname(file.replace(/\\/g, '/'));
}

export interface GoFuncFieldSynthesisSeal {
  edges: Edge[];
  attempts: SynthesisProposal[];
  derivedPartitions: DerivedPartitionUpdate[];
}

export interface GoFuncFieldSynthesisInput {
  queries: QueryBuilder;
  context: ResolutionContext;
  prior: { seek: ScopedSynthesisInput['seekProposals'] };
  priorReads: PriorReads;
  changedFiles: Iterable<string>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  maxPerChannel: number;
  onYield: MaybeYield;
}

/** File and producer receipts, with this run's replacements shadowing inherited postings. */
class GoFuncFieldPartitions {
  readonly updates: DerivedPartitionUpdate[] = [];
  readonly work = {
    files: 0, types: 0, literals: 0, selectors: 0, channels: 0, packageReads: 0, unkeyedPackageReads: 0, postingRows: 0,
  };
  private readonly replacements = new Map<string, readonly DerivedRead[]>();
  private readonly additions = new Map<string, DerivedRead[]>();
  private readonly fileStates = new Map<string, { indexed: boolean; generated: boolean }>();
  packageGeneration = 0;

  constructor(private readonly queries: QueryBuilder, private readonly context: ResolutionContext,
    private readonly prior?: PriorReads, private readonly capture?: GoFuncFieldCapture,
    private readonly coldState?: (file: string) => { indexed: boolean; generated: boolean },
    private readonly touchedLayout: (layout: string) => boolean = () => false) {}

  *priorPartition(boundary: string, partition: string): IterableIterator<DerivedRead> {
    for (const read of this.prior?.byPartition(boundary, PASS, partition) ?? []) {
      this.work.postingRows++;
      yield read;
    }
  }

  partition(boundary: string, partition: string): Iterable<DerivedRead> {
    return this.replacements.get(JSON.stringify([boundary, partition])) ?? this.priorPartition(boundary, partition);
  }

  *priorMembership(boundary: string, kind: string, key: string): IterableIterator<DerivedRead> {
    for (const read of this.prior?.byLookup(boundary, PASS, kind, key) ?? []) {
      this.work.postingRows++;
      yield read;
    }
  }

  *membership(boundary: string, kind: string, key: string): IterableIterator<DerivedRead> {
    yield* this.additions.get(JSON.stringify([boundary, kind, key])) ?? [];
    for (const read of this.priorMembership(boundary, kind, key)) {
      if (!this.replacements.has(JSON.stringify([boundary, read.partition]))) yield read;
    }
  }

  replace(boundary: string, partition: string, reads: readonly DerivedRead[]): void {
    this.updates.push({ boundary, pass: PASS, partition, reads });
    if (!this.prior) return;
    const address = JSON.stringify([boundary, partition]);
    if (this.replacements.has(address)) throw new Error('Replaced a Go function-field partition twice');
    this.replacements.set(address, reads);
    for (const read of reads) {
      if (read.lookupKind === DATA) continue;
      const key = JSON.stringify([boundary, read.lookupKind, read.lookupKey]);
      const hits = this.additions.get(key);
      if (hits) hits.push(read);
      else this.additions.set(key, [read]);
    }
  }

  fileState(file: string) {
    const stored = this.coldState?.(file) ?? this.fileStates.get(file);
    if (stored) return stored;
    const current = {
      indexed: file.endsWith('.go') && (this.context.isIndexedFile?.(file) ?? this.queries.getFileByPath(file) !== null),
      generated: this.queries.generatedPredicateFor([file])(file),
    };
    this.fileStates.set(file, current);
    return current;
  }

  async produce<T>(boundary: string, partition: string,
    evaluate: (evaluator: GoFuncFieldEvaluator, post: (kind: string, key: string, empty?: boolean) => void) => T | Promise<T>,
  ): Promise<T> {
    const reads = new Map<string, DerivedRead>();
    const post = (lookupKind: string, lookupKey: string, empty = false) => {
      const key = JSON.stringify([lookupKind, lookupKey]);
      const previous = reads.get(key);
      if (!previous || (previous.empty && !empty)) reads.set(key, { boundary, pass: PASS, partition, lookupKind, lookupKey, empty });
    };
    const inputs = new GoFuncFieldInputs(this.queries, this.context, {
      record: (kind, key, detail, digest, empty) => {
        this.capture?.record(kind, key, detail, digest);
        const address = PROBE_ADDRESSES[kind];
        if (address) post(address, ADJACENCY[kind] ? JSON.stringify([key, ADJACENCY[kind]]) : key, empty);
        if (kind === 'package') post(PACKAGE_READ, '', empty);
      },
    }, {
      fileState: file => {
        const state = this.fileState(file);
        post('file-state', file, !state.indexed);
        return state;
      },
      packageDir: (path, file) => this.packageDir(path, file, post),
    });
    const data = await evaluate(createGoFuncFieldEvaluator(inputs), post);
    post(DATA, JSON.stringify(data));
    this.replace(boundary, partition, [...reads.values()]);
    return data;
  }

  private readonly packages = new Map<string, { dir: string | null; layout: readonly string[] }>();

  /**
   * The package directory of import `path` from `file`, and the go-module-layout keys the
   * resolver's answer depends on (goModuleLayoutKeys). A retained answer carries its keys; a
   * miss asks the resolver and stores both. Every caller posts the keys, so a change that
   * touches one selects the producer, as a reference reader is selected.
   */
  packageDir(path: string, file: string, post?: (kind: string, key: string, empty?: boolean) => void): string | null {
    const key = JSON.stringify([this.packageGeneration, path, goFileDirectory(file)]);
    let answer = this.packages.get(key);
    if (!answer) {
      answer = this.retainedPackage(key) ?? this.resolvePackage(key, path, file);
      this.packages.set(key, answer);
    }
    for (const layout of answer.layout) post?.(GO_MODULE_LAYOUT, layout, answer.dir === null);
    return answer.dir;
  }

  /** A retained answer with its layout keys, unless one of them is touched (or it has none: an older base). */
  private retainedPackage(key: string): { dir: string | null; layout: readonly string[] } | undefined {
    let dir: string | null | undefined;
    const layout: string[] = [];
    for (const read of this.partition(PACKAGE, key)) {
      if (read.lookupKind === DATA) dir = JSON.parse(read.lookupKey) as string | null;
      else if (read.lookupKind === GO_MODULE_LAYOUT) layout.push(read.lookupKey);
    }
    if (dir === undefined || !layout.length || layout.some(this.touchedLayout)) return undefined;
    return { dir, layout };
  }

  private resolvePackage(key: string, path: string, file: string): { dir: string | null; layout: readonly string[] } {
    const layout: string[] = [];
    const dir = this.context.getGoPackageDir?.(path, file, observed => {
      if (!layout.includes(observed)) layout.push(observed);
    }) ?? null;
    this.work.packageReads++;
    // A resolver that reports no layout key leaves the answer's dependencies unknown.
    if (!layout.length) this.work.unkeyedPackageReads++;
    const empty = dir === null;
    this.replace(PACKAGE, key, [
      { boundary: PACKAGE, pass: PASS, partition: key, lookupKind: DATA, lookupKey: JSON.stringify(dir), empty },
      ...layout.map(lookupKey => ({ boundary: PACKAGE, pass: PASS, partition: key, lookupKind: GO_MODULE_LAYOUT, lookupKey, empty })),
    ]);
    return { dir, layout };
  }

  async discover(file: string, declarations?: readonly Node[]): Promise<IndexedFile> {
    this.work.files++;
    return this.produce(FILE, file, (evaluator, post) => {
      const input = evaluator.discover(file, declarations);
      for (const name of input.selectors) post(SELECTOR_NAME, name);
      const { indexed } = this.fileState(file);
      if (indexed) post(GO_FILE_DIRECTORY, goFileDirectory(file));
      return { ...input, indexed };
    });
  }

  setFirstGoFile(directory: string, first: string | null): void {
    this.replace(DIRECTORY, directory, [{ boundary: DIRECTORY, pass: PASS, partition: directory, lookupKind: DATA,
      lookupKey: JSON.stringify(first), empty: first === null }]);
  }

  /** Resolver module priority follows the first indexed Go path in each directory. */
  updateDirectory(directory: string, changes: ReadonlyMap<string, boolean>): boolean {
    const previous = dataAt<string | null>(this.priorPartition(DIRECTORY, directory)) ?? null;
    let addedFirst: string | null = null;
    for (const [file, added] of changes) {
      if (added && (addedFirst === null || compareSynthesisPaths(file, addedFirst) < 0)) addedFirst = file;
    }
    let next = addedFirst;
    if (previous !== null && changes.get(previous) !== false) {
      // A later insertion or deletion cannot move this directory in getGoModules.
      if (next === null || compareSynthesisPaths(previous, next) < 0) return false;
    } else if (previous !== null) {
      for (const { partition: file } of this.priorMembership(FILE, GO_FILE_DIRECTORY, directory)) {
        if (!changes.has(file) && (next === null || compareSynthesisPaths(file, next) < 0)) next = file;
      }
    }
    if (next === previous) return false;
    this.setFirstGoFile(directory, next);
    // The resolver always visits the root before any directory from the index.
    return directory !== '.';
  }

  async classify(owner: string): Promise<string[]> {
    this.work.types++;
    return this.produce(TYPE, owner, (evaluator, post) => {
      const fields = [...evaluator.fieldNames(owner)];
      for (const field of fields) post(FIELD_NAME, field);
      return fields;
    });
  }

  private collect(boundary: typeof LITERAL | typeof SELECTOR, partition: string,
    evaluate: (evaluator: GoFuncFieldEvaluator) => GoFuncFieldFact[] | Promise<GoFuncFieldFact[]>): Promise<GoFuncFieldFact[]> {
    return this.produce(boundary, partition, async (evaluator, post) => {
      const facts = await evaluate(evaluator);
      for (const fact of facts) {
        post(FACT_CHANNEL, fact.channel);
        if (fact.kind === 'copy') post(COPIED_CHANNEL, fact.from);
      }
      return facts;
    });
  }

  collectLiterals(owner: string, onYield: MaybeYield): Promise<GoFuncFieldFact[]> {
    this.work.literals++;
    return this.collect(LITERAL, owner, evaluator => evaluator.literals(owner, onYield));
  }

  collectSelectors(file: string, gate: readonly string[], hasField: (field: string) => boolean): Promise<GoFuncFieldFact[]> {
    this.work.selectors++;
    return this.collect(SELECTOR, file, evaluator => evaluator.selectors(file, gate, hasField));
  }

  settle(channel: string, facts: (channel: string) => readonly GoFuncFieldFact[], limit: number): GoFuncFieldAttempt[] {
    this.work.channels++;
    const attempts = evaluateGoFuncFieldChannel(channel, facts, limit);
    const pairs = new Set(attempts.map(({ edge }) => JSON.stringify([edge.source, edge.target])));
    const reads: DerivedRead[] = [{ boundary: CHANNEL, pass: PASS, partition: channel,
      lookupKind: 'settled', lookupKey: '', empty: attempts.length === 0 }];
    for (const lookupKey of pairs) reads.push({ boundary: CHANNEL, pass: PASS, partition: channel,
      lookupKind: PAIR, lookupKey, empty: false });
    this.replace(CHANNEL, channel, reads);
    return attempts;
  }
}

function dataAt<T>(reads: Iterable<DerivedRead>): T | undefined {
  for (const read of reads) if (read.lookupKind === DATA) return JSON.parse(read.lookupKey) as T;
  return undefined;
}

function hasFieldMember(reads: Iterable<DerivedRead>): boolean {
  for (const read of reads) if (!read.empty) return true;
  return false;
}

function factsByChannel(facts: readonly GoFuncFieldFact[]): Map<string, GoFuncFieldFact[]> {
  const groups = new Map<string, GoFuncFieldFact[]>();
  for (const fact of facts) {
    const group = groups.get(fact.channel);
    if (group) group.push(fact);
    else groups.set(fact.channel, [fact]);
  }
  return groups;
}

/** Cold discovery seals negative file, type, and site partitions, even on a project with no current edges. */
export async function sealGoFuncFieldSynthesis(queries: QueryBuilder, context: ResolutionContext,
  onYield: MaybeYield, maxPerChannel: number, capture?: GoFuncFieldCapture): Promise<GoFuncFieldSynthesisSeal> {
  const inputs = new GoFuncFieldInputs(queries, context, capture);
  const files = inputs.files();
  const fileSet = new Set(files);
  const generated = inputs.generated(files);
  const fileState = (file: string) => ({ indexed: fileSet.has(file), generated: generated(file) });
  const index = new GoFuncFieldPartitions(queries, context, undefined, capture, fileState);
  const declarations = new Map<string, Node[]>();
  let visited = 0;
  for (const kind of ['struct', 'type_alias'] as const) for (const node of inputs.declarations(kind)) {
    if ((++visited & 255) === 0) await onYield();
    if (generated(node.filePath)) continue;
    const list = declarations.get(node.filePath);
    if (list) list.push(node);
    else declarations.set(node.filePath, [node]);
  }
  if (capture) {
    const legacy = createGoFuncFieldEvaluator(new GoFuncFieldInputs(queries, context, capture, {
      fileState,
      packageDir: (path, file) => index.packageDir(path, file),
    }));
    for (const group of declarations.values()) {
      await onYield();
      legacy.witnessDeclaredPackages(group);
    }
  }
  const owners = new Set<string>();
  const discovered = new Map<string, IndexedFile>();
  const firstFiles = new Map<string, string>();
  for (const file of files) {
    await onYield();
    const current = await index.discover(file, declarations.get(file) ?? []);
    discovered.set(file, current);
    for (const owner of current.owners) owners.add(owner);
    const directory = goFileDirectory(file);
    const first = firstFiles.get(directory);
    if (first === undefined || compareSynthesisPaths(file, first) < 0) firstFiles.set(directory, file);
  }
  for (const [directory, first] of firstFiles) index.setFirstGoFile(directory, first);
  const byChannel = new Map<string, GoFuncFieldFact[]>();
  const collect = (facts: readonly GoFuncFieldFact[]) => {
    for (const fact of facts) {
      const entries = byChannel.get(fact.channel);
      if (entries) entries.push(fact);
      else byChannel.set(fact.channel, [fact]);
    }
  };
  const fields = new Set<string>();
  for (const owner of owners) {
    await onYield();
    for (const field of await index.classify(owner)) fields.add(field);
    collect(await index.collectLiterals(owner, onYield));
  }
  for (const [file, discovery] of discovered) {
    await onYield();
    collect(await index.collectSelectors(file, discovery.gate, field => fields.has(field)));
  }
  const attempts: GoFuncFieldAttempt[] = [];
  for (const channel of byChannel.keys()) {
    await onYield();
    for (const attempt of index.settle(channel, key => byChannel.get(key) ?? [], maxPerChannel)) attempts.push(attempt);
  }
  const edges = firstGoFuncFieldAttempts(attempts);
  const version = JSON.stringify([SCOPE_VERSION, maxPerChannel, index.packageGeneration]);
  index.replace(RECEIPT, '', [{ boundary: RECEIPT, pass: PASS, partition: '', lookupKind: DATA, lookupKey: version, empty: false }]);
  return { edges, attempts: attempts.map((attempt, ordinal) => ({ ...attempt, pass: PASS, ordinal })), derivedPartitions: index.updates };
}

export async function planScopedGoFuncFieldSynthesis(input: GoFuncFieldSynthesisInput) {
  const { queries, context, priorReads, onYield, maxPerChannel } = input;
  const changedLookups = [...input.changedLookups];
  const touchedLayouts = new Set(changedLookups.filter(({ kind }) => kind === GO_MODULE_LAYOUT).map(({ key }) => key));
  const index = new GoFuncFieldPartitions(queries, context, priorReads, undefined, undefined, layout => touchedLayouts.has(layout));
  const derivedPartitions = index.updates;
  const settledPasses: string[] = [];
  const globalPasses: string[] = [];
  const proposalReplacements: SynthesisProposalReplacement[] = [];
  const registryUpdates: RegistryUpdates = [];
  const result = { derivedPartitions, settledPasses, globalPasses, proposalReplacements, registryUpdates, work: index.work };
  if (!input.activePasses.has(PASS)) return result;
  const format = dataAt<[number, number, number]>(index.priorPartition(RECEIPT, ''));
  if (!format || format[0] !== SCOPE_VERSION || format[1] !== maxPerChannel || !Number.isSafeInteger(format[2])) return result;
  index.packageGeneration = format[2];

  const files = new Set([...input.changedFiles].filter(file => file.endsWith('.go')));
  const owners = new Set<string>();
  const literals = new Set<string>();
  const selectors = new Set<string>();
  const selected = [owners, literals, selectors];
  const addresses = new Map<string, { kind: string; key: string }>();
  let packageTopologyChanged = false;
  for (const lookup of changedLookups) {
    if ((lookup.kind === 'graph-file' || lookup.kind === 'source') && lookup.key.endsWith('.go')) files.add(lookup.key);
    if (lookup.kind === 'source' && /(?:^|\/)go\.mod$/.test(lookup.key)) packageTopologyChanged = true;
    addresses.set(JSON.stringify([lookup.kind, lookup.key]), lookup);
  }
  const oldFiles = new Map<string, IndexedFile | undefined>();
  const directoryChanges = new Map<string, Map<string, boolean>>();
  for (const file of files) {
    const previous = dataAt<IndexedFile>(index.priorPartition(FILE, file));
    oldFiles.set(file, previous);
    const indexed = index.fileState(file).indexed;
    if ((previous?.indexed ?? false) !== indexed) {
      const directory = goFileDirectory(file);
      let changes = directoryChanges.get(directory);
      if (!changes) directoryChanges.set(directory, changes = new Map());
      changes.set(file, indexed);
    }
    for (const kind of ['source', 'graph-file', 'file-state']) addresses.set(JSON.stringify([kind, file]), { kind, key: file });
  }
  for (const [directory, changes] of directoryChanges) {
    await onYield();
    if (index.updateDirectory(directory, changes)) packageTopologyChanged = true;
  }
  if (packageTopologyChanged) {
    index.packageGeneration++;
    const version = JSON.stringify([SCOPE_VERSION, maxPerChannel, index.packageGeneration]);
    index.replace(RECEIPT, '', [{ boundary: RECEIPT, pass: PASS, partition: '', lookupKind: DATA, lookupKey: version, empty: false }]);
    addresses.set(PACKAGE_READ, { kind: PACKAGE_READ, key: '' });
  }
  for (const { kind, key } of addresses.values()) {
    await onYield();
    for (const [i, boundary] of PRODUCER_BOUNDARIES.entries()) {
      for (const hit of index.priorMembership(boundary, kind, key)) selected[i]!.add(hit.partition);
    }
  }
  for (const [file, previous] of oldFiles) {
    await onYield();
    for (const owner of previous?.owners ?? []) owners.add(owner);
    for (const owner of (await index.discover(file)).owners) owners.add(owner);
    selectors.add(file);
  }

  const fieldChanges = new Set<string>();
  for (const owner of owners) {
    await onYield();
    const previous = new Set(dataAt<string[]>(index.priorPartition(TYPE, owner)) ?? []);
    const current = new Set(await index.classify(owner));
    for (const field of previous) if (!current.has(field)) fieldChanges.add(field);
    for (const field of current) if (!previous.has(field)) fieldChanges.add(field);
    if ([...previous].some(field => !current.has(field)) || [...current].some(field => !previous.has(field))) literals.add(owner);
  }
  const active = new Map<string, boolean>();
  const hasField = (field: string): boolean => {
    const old = active.get(field);
    if (old !== undefined) return old;
    const current = hasFieldMember(index.membership(TYPE, FIELD_NAME, field));
    active.set(field, current);
    return current;
  };
  for (const field of fieldChanges) {
    const previous = hasFieldMember(index.priorMembership(TYPE, FIELD_NAME, field));
    if (previous === hasField(field)) continue;
    for (const hit of index.membership(FILE, SELECTOR_NAME, field)) selectors.add(hit.partition);
  }

  const changedChannels = new Set<string>();
  const changedDirect = new Set<string>();
  const factCache = new Map<string, Map<string, GoFuncFieldFact[]>>();
  const compareFacts = (boundary: string, partition: string, values: readonly GoFuncFieldFact[]) => {
    const previous = factsByChannel(dataAt<GoFuncFieldFact[]>(index.priorPartition(boundary, partition)) ?? []);
    const current = factsByChannel(values);
    factCache.set(JSON.stringify([boundary, partition]), current);
    for (const channel of new Set([...previous.keys(), ...current.keys()])) {
      const before = previous.get(channel) ?? [];
      const after = current.get(channel) ?? [];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changedChannels.add(channel);
      if (JSON.stringify(before.filter(fact => fact.kind === 'direct')) !== JSON.stringify(after.filter(fact => fact.kind === 'direct'))) {
        changedDirect.add(channel);
      }
    }
  };
  for (const owner of literals) {
    await onYield();
    compareFacts(LITERAL, owner, await index.collectLiterals(owner, onYield));
  }
  for (const file of selectors) {
    await onYield();
    const discovery = dataAt<IndexedFile>(index.partition(FILE, file));
    if (!discovery) throw new Error('Missing Go function-field selector membership');
    compareFacts(SELECTOR, file, await index.collectSelectors(file, discovery.gate, hasField));
  }

  function factsIn(boundary: string, partition: string): Map<string, GoFuncFieldFact[]> {
    const key = JSON.stringify([boundary, partition]);
    const cached = factCache.get(key);
    if (cached) return cached;
    const facts = dataAt<GoFuncFieldFact[]>(index.partition(boundary, partition));
    if (!facts) throw new Error('Missing Go function-field channel membership');
    const grouped = factsByChannel(facts);
    factCache.set(key, grouped);
    return grouped;
  }
  for (const channel of changedDirect) {
    await onYield();
    for (const boundary of SITE_BOUNDARIES) for (const hit of index.membership(boundary, COPIED_CHANNEL, channel)) {
      for (const [destination, facts] of factsIn(boundary, hit.partition)) {
        if (facts.some(fact => fact.kind === 'copy' && fact.from === channel)) changedChannels.add(destination);
      }
    }
  }
  const channelCache = new Map<string, GoFuncFieldFact[]>();
  const factsOf = (channel: string): readonly GoFuncFieldFact[] => {
    const cached = channelCache.get(channel);
    if (cached) return cached;
    const facts: GoFuncFieldFact[] = [];
    for (const boundary of SITE_BOUNDARIES) for (const hit of index.membership(boundary, FACT_CHANNEL, channel)) {
      const found = factsIn(boundary, hit.partition).get(channel);
      if (!found?.length) throw new Error('Missing Go function-field facts for a posted channel');
      for (const fact of found) facts.push(fact);
    }
    channelCache.set(channel, facts);
    return facts;
  };
  const touched = new Map<string, SynthesisProposal[]>();
  for (const channel of changedChannels) {
    await onYield();
    for (const read of index.priorPartition(CHANNEL, channel)) {
      if (read.lookupKind === PAIR && !touched.has(read.lookupKey)) touched.set(read.lookupKey, []);
    }
    const attempts = index.settle(channel, factsOf, maxPerChannel);
    attempts.sort((a, b) => compareSynthesisProposalOrders(a.order, b.order));
    const proposals = attempts.map((attempt, ordinal) => ({ ...attempt, pass: PASS, ordinal }));
    proposalReplacements.push({ pass: PASS, partition: channel, proposals });
    for (const proposal of proposals) {
      const key = JSON.stringify([proposal.edge.source, proposal.edge.target]);
      const entries = touched.get(key);
      if (entries) entries.push(proposal);
      else touched.set(key, [proposal]);
    }
  }
  for (const [pair, proposals] of touched) {
    await onYield();
    const [source, target] = JSON.parse(pair) as [string, string];
    const previous = input.prior.seek(source, target);
    if (!previous) throw new Error('Unreadable Go function-field proposal receipt');
    for (const contender of previous) if (contender.pass === PASS) {
      if (!contender.order) throw new Error('Missing Go function-field proposal order');
      if (!changedChannels.has(contender.order.partition)) proposals.push(contender);
    }
    proposals.sort((a, b) => compareSynthesisProposalOrders(a.order!, b.order!));
    registryUpdates.push({ source, target, pass: PASS, proposals });
  }
  // A miss asks the resolver's Go module inventory. Its answer is keyed by the go-module-layout
  // keys the resolver reports, which the calling producers posted; without them it stays global.
  if (index.work.unkeyedPackageReads) globalPasses.push(PASS);
  settledPasses.push(PASS);
  return result;
}
