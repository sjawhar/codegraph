import type { Node } from '../../types';
import type { FrameworkExtractionResult, ResolutionContext, UnresolvedRef } from '../types';
import type { PostExtractPartitions, PostExtractReads } from './post-extract-partitions';

export interface ReactTableEntry {
  file: string;
  at: number;
  prefix: string[];
  layouts: string[];
}

export interface ReactTableSeed {
  entry: ReactTableEntry;
  siteIndex: number;
  resultIndex: number;
}

export interface ReactTableOutput extends FrameworkExtractionResult {
  seeds: ReactTableSeed[];
}

export interface ReactOrderedReference {
  coordinate: string;
  reference: UnresolvedRef;
}

interface TableEvaluator {
  consumers(context: ResolutionContext): Iterable<string>;
  readsTables(file: string, context: ResolutionContext): boolean;
  seeds(file: string, context: ResolutionContext): ReactTableSeed[];
  table(entry: ReactTableEntry, context: ResolutionContext, now: number): ReactTableOutput;
}

interface Coordinate {
  depth: number;
  path: string;
}

interface Admission {
  entry: ReactTableEntry;
  coordinate: Coordinate;
  input: string;
  seeds: ReactTableSeed[];
  owners: string[];
}

interface Owner {
  node: Node;
  occurrences: ReactOrderedReference[];
}

interface QueueState {
  count: number;
  /** All omitted candidates follow this coordinate when the queue is full. */
  ceiling?: string;
}

export interface ReactTablePlan {
  result: FrameworkExtractionResult;
  paths?: ReadonlySet<string>;
  appended: ReactOrderedReference[];
  removed: ReactOrderedReference[];
  removedNodeIds: string[];
}

export const REACT_TABLE_PASS = 'react:cross-file';
const MAX_TABLES = 512;
const CONSUMER = 'consumer\0';
const ADMISSION = 'admission\0';
const TABLE_INPUT = 'table-input\0';
const OWNER = 'route-owner\0';
const CONSUMER_ORDER = 'consumer-order\0';
const QUEUE_STATE = '\0queue-state';

/** Original occurrence addresses for one predecessor route, including equal payloads. */
export function readReactReferenceOrder(
  previous: Pick<PostExtractReads, 'byPartition'>, ownerId: string,
): readonly ReactOrderedReference[] {
  for (const read of previous.byPartition('post-extract', REACT_TABLE_PASS, OWNER + ownerId)) {
    if (read.lookupKind === 'winner') return (JSON.parse(read.lookupKey) as Owner).occurrences;
  }
  return [];
}

function slot(index: number): string {
  return index.toString(16).padStart(8, '0');
}

function pathKey(file: string): string {
  let key = '';
  for (let i = 0; i < file.length; i++) key += (file.charCodeAt(i) + 1).toString(16).padStart(5, '0');
  return key;
}

function orderKey(coordinate: Coordinate): string {
  return coordinate.depth.toString(16).padStart(3, '0') + coordinate.path;
}

function compareOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Use the same identity as the stock enqueue, including its prefix separator. */
function tableKey(entry: ReactTableEntry): string {
  return `${entry.file}\0${entry.at}\0${entry.prefix.join('\0')}`;
}

function outputPartition(entry: ReactTableEntry): string {
  return TABLE_INPUT + JSON.stringify([tableKey(entry), entry]);
}

interface ConsumerBranch {
  children: string[];
  file?: string;
}

/** Seek consumer paths in JS string order without scanning beyond the queue cap. */
class ConsumerOrder {
  private readonly branches = new Map<string, ConsumerBranch>();
  private readonly changed = new Set<string>();

  constructor(private readonly partitions: PostExtractPartitions) {}

  private branch(key: string): ConsumerBranch {
    let branch = this.branches.get(key);
    if (!branch) {
      const saved = [...this.partitions.prior(CONSUMER_ORDER + key)].find(read => read.lookupKind === 'branch');
      branch = saved ? JSON.parse(saved.lookupKey) as ConsumerBranch : { children: [] };
      this.branches.set(key, branch);
    }
    return branch;
  }

  set(file: string, present: boolean): void {
    const key = pathKey(file);
    const leaf = this.branch(key);
    if ((leaf.file !== undefined) === present) return;
    leaf.file = present ? file : undefined;
    this.changed.add(key);
    for (let i = key.length; i > 0; i--) {
      const child = this.branch(key.slice(0, i));
      const parentKey = key.slice(0, i - 1);
      const parent = this.branch(parentKey);
      const digit = key[i - 1]!;
      const index = parent.children.indexOf(digit);
      const attached = child.file !== undefined || child.children.length > 0;
      if (attached === (index >= 0)) break;
      if (attached) {
        parent.children.push(digit);
        parent.children.sort();
      } else parent.children.splice(index, 1);
      this.changed.add(parentKey);
    }
  }

  *files(): IterableIterator<string> {
    const stack = [''];
    while (stack.length) {
      const key = stack.pop()!;
      const branch = this.branch(key);
      if (branch.file !== undefined) yield branch.file;
      for (let i = branch.children.length - 1; i >= 0; i--) stack.push(key + branch.children[i]!);
    }
  }

  flush(): void {
    for (const key of this.changed) {
      const partition = CONSUMER_ORDER + key;
      const branch = this.branch(key);
      if (branch.file !== undefined || branch.children.length > 0) {
        this.partitions.record(partition, 'branch', JSON.stringify(branch));
      } else this.partitions.evaluate(partition, () => {});
    }
  }
}

/** Reuse the same ordered admission for a full index and each dirty table component. */
export function planReactTables(context: ResolutionContext, evaluator: TableEvaluator, active: boolean,
  partitions?: PostExtractPartitions): ReactTablePlan {
  const scope = partitions?.scope;
  const full = !scope || active && !scope.previousFrameworks.includes('react');
  const dirty = partitions?.dirtyPaths(() => false) ?? new Set<string>();
  const changedFiles = new Set(scope?.changedPaths);
  const dirtyConsumers = new Set<string>();
  const dirtyTables = new Set<string>();
  for (const partition of dirty) {
    if (partition.startsWith(CONSUMER)) dirtyConsumers.add(partition.slice(CONSUMER.length));
    else if (partition.startsWith(TABLE_INPUT)) {
      const [key] = JSON.parse(partition.slice(TABLE_INPUT.length)) as [string, ReactTableEntry];
      dirtyTables.add(key);
    }
  }
  if (active && full) {
    for (const file of evaluator.consumers(context)) dirtyConsumers.add(file);
  } else if (active) {
    for (const file of changedFiles) if (evaluator.readsTables(file, context)) dirtyConsumers.add(file);
  } else {
    for (const read of partitions?.lookup('consumer', '') ?? []) dirtyConsumers.add(read.partition.slice(CONSUMER.length));
  }

  const consumerOrder = partitions && new ConsumerOrder(partitions);
  const consumers = new Map<string, ReactTableSeed[]>();
  const oldConsumers = new Map<string, ReactTableSeed[]>();
  const previousTables = new Map<string, Admission | undefined>();
  const outputs = new Map<string, ReactTableOutput>();
  const evaluatedInputs = new Set<string>();
  const affected = new Set<string>(dirtyTables);
  const now = Date.now();

  function prior<T>(partition: string, kind: string): T | undefined {
    for (const read of partitions?.prior(partition) ?? []) {
      if (read.lookupKind === kind) return JSON.parse(read.lookupKey) as T;
    }
    return undefined;
  }

  function previousConsumer(file: string): ReactTableSeed[] {
    let seeds = oldConsumers.get(file);
    if (!seeds) {
      seeds = prior<ReactTableSeed[]>(CONSUMER + file, 'seeds') ?? [];
      oldConsumers.set(file, seeds);
    }
    return seeds;
  }

  function previousTable(key: string): Admission | undefined {
    if (!previousTables.has(key)) previousTables.set(key, prior<Admission>(ADMISSION + key, 'state'));
    return previousTables.get(key);
  }

  function output(input: string, entry: ReactTableEntry, refresh: boolean): ReactTableOutput {
    let result = outputs.get(input);
    if (result) return result;
    if (!refresh) result = prior<ReactTableOutput>(input, 'output');
    if (!result) {
      result = partitions ? partitions.evaluate(input, view => evaluator.table(entry, view, now))
        : evaluator.table(entry, context, now);
      evaluatedInputs.add(input);
      partitions?.record(input, 'output', JSON.stringify(result));
    }
    outputs.set(input, result);
    return result;
  }

  const changedSeeds = new Map<string, Set<string>>();
  for (const file of dirtyConsumers) {
    const partition = CONSUMER + file;
    const compute = (view: ResolutionContext) => active && (full || evaluator.readsTables(file, view))
      ? evaluator.seeds(file, view) : [];
    const seeds = partitions ? partitions.evaluate(partition, compute) : compute(context);
    const before = previousConsumer(file);
    consumers.set(file, seeds);
    if (Boolean(seeds.length) !== Boolean(before.length)) consumerOrder?.set(file, seeds.length > 0);
    if (seeds.length) {
      partitions?.record(partition, 'consumer', '');
      partitions?.record(partition, 'seeds', JSON.stringify(seeds));
    }
    for (const seed of before) affected.add(tableKey(seed.entry));
    for (const seed of seeds) {
      const key = tableKey(seed.entry);
      affected.add(key);
      partitions?.record(partition, 'seed-table', key);
      let files = changedSeeds.get(key);
      if (!files) changedSeeds.set(key, (files = new Set()));
      files.add(file);
    }
  }
  consumerOrder?.flush();

  function evaluateQueue(files: Iterable<string>, keys?: Set<string>): Map<string, Admission> {
    const queue = new Map<string, Admission>();
    const pending: Array<{ key: string; entry: ReactTableEntry; coordinate: Coordinate }> = [];
    const queued = new Set<string>();
    function enqueue(entry: ReactTableEntry, coordinate: Coordinate) {
      if (queued.size >= MAX_TABLES) return;
      const key = tableKey(entry);
      if (queued.has(key)) return;
      queued.add(key);
      pending.push({ key, entry, coordinate });
    }
    if (!active) return queue;
    for (const file of files) {
      if (queued.size >= MAX_TABLES) break;
      const seeds = consumers.get(file) ?? previousConsumer(file);
      const prefix = pathKey(file) + '00000';
      for (const { entry, siteIndex, resultIndex } of seeds) {
        if (!keys || keys.has(tableKey(entry))) {
          enqueue(entry, { depth: 0, path: prefix + slot(siteIndex) + slot(resultIndex) });
        }
      }
    }
    for (const { key, entry, coordinate } of pending) {
      keys?.add(key);
      const input = outputPartition(entry);
      const before = previousTable(key);
      const oldInputs = before?.input === input && !dirty.has(input) ? before : undefined;
      const scan = oldInputs ?? output(input, entry, dirty.has(input));
      const owners = 'owners' in scan ? scan.owners : scan.nodes.map(node => node.id);
      queue.set(key, { entry, coordinate, input, seeds: scan.seeds, owners });
      for (const { entry: child, siteIndex, resultIndex } of scan.seeds) {
        enqueue(child, { depth: coordinate.depth + 1, path: coordinate.path + slot(siteIndex) + slot(resultIndex) });
      }
    }
    return queue;
  }

  const state = prior<QueueState>(QUEUE_STATE, 'state') ?? { count: 0 };
  const componentConsumers = new Set<string>();
  const expanded = new Set<string>();
  function expandComponent(): void {
    for (const key of affected) {
      if (expanded.has(key)) continue;
      expanded.add(key);
      for (const file of changedSeeds.get(key) ?? []) componentConsumers.add(file);
      for (const read of partitions?.lookup('seed-table', key) ?? []) {
        const file = read.partition.slice(CONSUMER.length);
        if (!dirtyConsumers.has(file)) componentConsumers.add(file);
      }
      for (const read of partitions?.lookup('parent-table', key) ?? []) affected.add(read.partition.slice(ADMISSION.length));
      for (const seed of previousTable(key)?.seeds ?? []) affected.add(tableKey(seed.entry));
    }
  }

  let matches: Map<string, Admission>;
  let nextState: QueueState;
  function fullQueue(): Map<string, Admission> {
    return evaluateQueue(full ? [...consumers.keys()].sort() : consumerOrder?.files() ?? []);
  }
  function queueState(queue: Map<string, Admission>): QueueState {
    let last: string | undefined;
    for (const entry of queue.values()) last = orderKey(entry.coordinate);
    return { count: queue.size, ...(queue.size === MAX_TABLES ? { ceiling: last } : {}) };
  }

  if (full || !active) {
    // Framework activation starts a fresh queue. Deactivation withdraws all
    // admitted owners and masks their input partitions below.
    matches = fullQueue();
    nextState = queueState(matches);
  } else {
    // The predecessor's undirected table/proposal component includes all
    // possible earlier owners. Discovery of a new link may expose another
    // retained seed, in which case rerun admission with the expanded roots.
    do {
      expandComponent();
      matches = evaluateQueue([...componentConsumers].sort(), affected);
    } while (expanded.size !== affected.size);
    let oldCount = 0;
    for (const key of affected) if (previousTable(key)) oldCount++;
    const count = state.count - oldCount + matches.size;
    // Reuse the saved ceiling only if this component finished its queue.
    // A full component can hide a new contender before the previous ceiling.
    const withinCeiling = state.ceiling !== undefined && matches.size < MAX_TABLES && matches.size === oldCount &&
      [...matches].every(([key, entry]) => previousTable(key) && orderKey(entry.coordinate) <= state.ceiling!);
    if (state.count < MAX_TABLES && count < MAX_TABLES) nextState = { count };
    else if (withinCeiling) nextState = state;
    else {
      matches = fullQueue();
      nextState = queueState(matches);
      for (const read of partitions?.lookup('admitted-table', '') ?? []) affected.add(read.partition.slice(ADMISSION.length));
    }
  }
  if (!active) {
    for (const read of partitions?.lookup('admitted-table', '') ?? []) affected.add(read.partition.slice(ADMISSION.length));
  }
  if (full || state.count !== nextState.count || state.ceiling !== nextState.ceiling) {
    partitions?.record(QUEUE_STATE, 'state', JSON.stringify(nextState));
  }
  for (const key of matches.keys()) affected.add(key);

  const ownersChanged = new Map<string, Set<string>>();
  const unused = new Set(evaluatedInputs);
  for (const key of affected) {
    const before = previousTable(key);
    const after = matches.get(key);
    if (after) unused.delete(after.input);
    if (before && before.input !== after?.input) unused.add(before.input);
    if (!before && !after) continue;
    if (before && after && !dirty.has(after.input) && before.input === after.input &&
        orderKey(before.coordinate) === orderKey(after.coordinate)) continue;
    const partition = ADMISSION + key;
    if (after) {
      partitions?.record(partition, 'state', JSON.stringify(after));
      partitions?.record(partition, 'admitted-table', '');
      for (const child of after.seeds) partitions?.record(partition, 'parent-table', tableKey(child.entry));
      for (const id of after.owners) partitions?.record(partition, 'route-table', id);
    } else partitions?.clear(partition);
    for (const id of before?.owners ?? []) if (!ownersChanged.has(id)) ownersChanged.set(id, new Set());
    for (const id of after?.owners ?? []) {
      let contenders = ownersChanged.get(id);
      if (!contenders) ownersChanged.set(id, (contenders = new Set()));
      contenders.add(key);
    }
  }
  for (const input of unused) partitions?.clear(input);

  for (const file of changedFiles) {
    for (const read of partitions?.lookup('owner-file', file) ?? []) {
      const id = read.partition.slice(OWNER.length);
      if (!ownersChanged.has(id)) ownersChanged.set(id, new Set());
    }
  }
  const changedOwners = new Map<string, Owner | undefined>();
  const indexedOutput = new Map<string, Map<string, Owner>>();
  const tableOwners = new Map<Admission, Set<string>>();
  const appended: ReactOrderedReference[] = [];
  const removed: ReactOrderedReference[] = [];
  const removedNodeIds: string[] = [];
  const paths = new Set<string>();

  function ownerFor(table: Admission, id: string): Owner {
    let owners = indexedOutput.get(table.input);
    if (!owners) {
      owners = new Map();
      const result = output(table.input, table.entry, dirty.has(table.input));
      const prefix = orderKey(table.coordinate);
      for (const node of result.nodes) owners.set(node.id, { node, occurrences: [] });
      for (const [index, reference] of result.references.entries()) {
        owners.get(reference.fromNodeId)!.occurrences.push({ coordinate: prefix + slot(index), reference });
      }
      indexedOutput.set(table.input, owners);
    }
    return owners.get(id)!;
  }

  for (const [id, contenders] of ownersChanged) {
    const partition = OWNER + id;
    const before = prior<Owner>(partition, 'winner');
    for (const read of partitions?.lookup('route-table', id) ?? []) contenders.add(read.partition.slice(ADMISSION.length));
    let winner: Admission | undefined;
    for (const key of contenders) {
      const table = affected.has(key) ? matches.get(key) : previousTable(key);
      if (!table) continue;
      let ids = tableOwners.get(table);
      if (!ids) tableOwners.set(table, (ids = new Set(table.owners)));
      if (!ids.has(id)) continue;
      if (!winner || orderKey(table.coordinate) < orderKey(winner.coordinate)) winner = table;
    }
    const after = winner ? ownerFor(winner, id) : undefined;
    const file = (after ?? before)?.node.filePath;
    const replaced = file !== undefined && changedFiles.has(file);
    const oldRefs = new Map((before?.occurrences ?? []).map(ref => [ref.coordinate, JSON.stringify(ref.reference)]));
    const newRefs = new Map((after?.occurrences ?? []).map(ref => [ref.coordinate, JSON.stringify(ref.reference)]));
    const withdrawn = (before?.occurrences ?? []).filter(ref => replaced || newRefs.get(ref.coordinate) !== oldRefs.get(ref.coordinate));
    const added = (after?.occurrences ?? []).filter(ref => replaced || oldRefs.get(ref.coordinate) !== newRefs.get(ref.coordinate));
    if (!replaced && !withdrawn.length && !added.length && sameNode(before?.node, after?.node)) continue;
    changedOwners.set(id, after);
    if (before) paths.add(before.node.filePath);
    if (after) paths.add(after.node.filePath);
    for (const ref of withdrawn) removed.push(ref);
    for (const ref of added) appended.push(ref);
    if (after) {
      partitions?.record(partition, 'winner', JSON.stringify(after));
      partitions?.record(partition, 'owner-file', after.node.filePath);
    } else if (before) {
      removedNodeIds.push(id);
      partitions?.clear(partition);
    }
  }

  const nodes: Node[] = [];
  const occurrences: ReactOrderedReference[] = [];
  function add(owner: Owner | undefined) {
    if (!owner) return;
    nodes.push(owner.node);
    for (const ref of owner.occurrences) occurrences.push(ref);
  }
  if (!scope) {
    // Full-index output also retains the order of first node ownership.
    const emitted = new Set<string>();
    for (const table of matches.values()) for (const id of table.owners) {
      if (emitted.has(id)) continue;
      emitted.add(id);
      add(changedOwners.get(id));
    }
  } else {
    for (const owner of changedOwners.values()) add(owner);
    for (const file of paths) {
      for (const read of partitions?.lookup('owner-file', file) ?? []) {
        const id = read.partition.slice(OWNER.length);
        if (!changedOwners.has(id)) add(prior<Owner>(read.partition, 'winner'));
      }
    }
  }
  function ordered(a: ReactOrderedReference, b: ReactOrderedReference) {
    return compareOrder(a.coordinate, b.coordinate);
  }
  return { result: { nodes, references: occurrences.sort(ordered).map(ref => ref.reference) },
    paths: scope ? paths : undefined, appended: appended.sort(ordered), removed: removed.sort(ordered), removedNodeIds };
}

function sameNode(a: Node | undefined, b: Node | undefined): boolean {
  if (!a || !b) return a === b;
  const { updatedAt: _a, ...left } = a;
  const { updatedAt: _b, ...right } = b;
  return JSON.stringify(left) === JSON.stringify(right);
}
