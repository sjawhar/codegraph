/**
 * A counter of the whole-population reads a c4 evaluator makes in a scoped run
 * (INFRA-6812 R9, D6, PR c4; design rules 2-4): a read of every node of a kind,
 * every node of a (language, kind), the indexed file set or every declaration
 * file, made by `partitioner.evaluate` or `partitioner.candidates` while no
 * partition and no memo fill records reads. Such a read is neither recorded nor
 * refused (`SynthesisReads.read` records nothing then, and `captureQueries` calls
 * straight through), so a scoped run that rebuilds a table from the whole domain
 * passes every capture test; this counter is what sees it.
 *
 * {@link countingWholeScans} wraps an evaluator: its `evaluate` and `candidates`
 * read through a view whose `ctx` and `queries` classify each call made outside
 * every partition by the same keys a recorded call posts (`QUERY_CAPTURE` for
 * the QueryBuilder, the observer's switch in ../dependency-reads.ts for the
 * context) and count the population reads among them. A call inside a partition
 * or a memo fill goes through unchanged. {@link takeTailWholeScans} reads the
 * counts and clears them.
 */
import type { QueryBuilder } from '../../db/queries';
import { observeResolutionContext, type ObservedContextMethod, type ResolutionReadCapture } from '../dependency-reads';
import type { CapturedView, SynthesisSelection, SynthPartitioner, SynthPassEvaluator } from '../synthesis-pass-evaluators';
import { QUERY_CAPTURE } from '../synthesis-queries';
import type { SynthesisReads } from '../synthesis-reads';
import type { ResolutionContext } from '../types';

/** The kind this counter gives a read of {@link UNMAPPED_WHOLE_SCANS}, which posts no key of its own. */
const WHOLE_SCAN = 'whole-scan';

/**
 * The lookup kinds whose one read covers a population: a kind's nodes, a
 * (language, kind)'s nodes, the indexed file set. The read of every declaration
 * file (`ambient` `declaration-files`, which `getDeclarationFiles` and the ambient
 * lookups post) is one too.
 */
const POPULATION_KINDS: Readonly<Record<string, true>> = {
  'node-kind': true, 'language-kind': true, 'source-order': true, [WHOLE_SCAN]: true,
};

/**
 * QueryBuilder reads of a whole population that `QUERY_CAPTURE` leaves unmapped
 * (refused while reads are recorded, so only a call outside every partition can
 * make one). The type fails to compile when a member is renamed or removed.
 */
const UNMAPPED_WHOLE_SCANS: Readonly<Partial<Record<keyof QueryBuilder, true>>> = {
  getAllNodes: true, getAllNodeNames: true, iterateNodeNames: true, getDistinctNodeNames: true, getDistinctFileLanguages: true,
  getFilePathsOfLanguage: true,
};

/**
 * The context members the observer answers itself (dependency-reads.ts
 * `ViewAnswered`), which its switch does not classify. `getDeclarationFiles` is
 * among them and is classified here: it reads every `.d.ts`.
 */
const OBSERVER_ANSWERED: Readonly<Record<Exclude<keyof ResolutionContext, ObservedContextMethod>, true>> = {
  input: true, observeDependency: true, captureDependencyMemo: true, replayDependencyMemo: true,
  getPythonModuleLayout: true, getDeclarationFiles: true, observePythonLookup: true, isOutOfRepoImport: true,
  isDeclaredPackage: true, narrowSourceRead: true,
};

type Phase = 'candidates' | 'evaluate';
type Address = readonly [kind: string, key: string];
type Method = (...args: unknown[]) => unknown;

/** pass -> `"<phase> <member> <kind> [<key>]"` -> calls. Bounded by the distinct read sites. */
let counts = new Map<string, Map<string, number>>();

/** The whole-population reads counted since the last call, by pass, and clears them. */
export function takeTailWholeScans(): Record<string, Record<string, number>> {
  const taken = Object.fromEntries([...counts].map(([pass, sites]) => [pass, Object.fromEntries(sites)]));
  counts = new Map();
  return taken;
}

/** Counts each population address of one call once. */
function count(pass: string, phase: Phase, member: string, addresses: Iterable<Address>): void {
  const seen = new Set<string>();
  for (const [kind, key] of addresses) {
    if (!Object.hasOwn(POPULATION_KINDS, kind) && !(kind === 'ambient' && key === 'declaration-files')) continue;
    const site = `${phase} ${member} ${kind} [${key}]`;
    if (seen.has(site)) continue;
    seen.add(site);
    let sites = counts.get(pass);
    if (!sites) counts.set(pass, sites = new Map());
    sites.set(site, (sites.get(site) ?? 0) + 1);
  }
}

/** A one-shot iterator argument is read twice (by the query and by its keys), so it is held as an array (as captureQueries holds it). */
function heldArgument(arg: unknown): unknown {
  const oneShot = arg !== null && typeof arg === 'object' && Symbol.iterator in arg && 'next' in arg && typeof arg.next === 'function';
  return oneShot ? Array.from(arg as Iterable<unknown>) : arg;
}

/** The keys a QueryBuilder call posts when recorded: its `QUERY_CAPTURE` entry, applied to the call's arguments and answer. */
function queryAddresses(member: string, args: unknown[], answer: unknown): Address[] {
  if (Object.hasOwn(UNMAPPED_WHOLE_SCANS, member)) return [[WHOLE_SCAN, '']];
  const mapping = (QUERY_CAPTURE as unknown as Readonly<Record<string, unknown>>)[member];
  if (typeof mapping !== 'function') return [];
  const addresses: Address[] = [];
  (mapping as (record: (kind: string, key: string) => void, args: unknown[], answer: unknown) => void)(
    (kind, key) => addresses.push([kind, key]), args, answer);
  return addresses;
}

/** The view's QueryBuilder, counting the population reads of each call made outside every partition. */
function countingQueries(queries: QueryBuilder, reads: SynthesisReads, onCall: (member: string, addresses: Address[]) => void): QueryBuilder {
  const wrappers = new Map<string, { value: Method; wrapper: Method }>();
  return new Proxy(queries, {
    get(target, member) {
      const value: unknown = Reflect.get(target, member, target);
      if (typeof member !== 'string' || typeof value !== 'function') return value;
      const known = wrappers.get(member);
      if (known?.value === value) return known.wrapper;
      const method = value as Method;
      const wrapper: Method = (...args) => {
        if (reads.recording) return method.apply(target, args);
        const held = args.map(heldArgument);
        const answer = method.apply(target, held);
        onCall(member, queryAddresses(member, held, answer));
        return answer;
      };
      wrappers.set(member, { value: method, wrapper });
      return wrapper;
    },
  });
}

/**
 * The view's context, counting the population reads of each call made outside
 * every partition. A call is classified by the observer's own switch, run over a
 * stub that answers with the call's real answer; only the members the view holds
 * when it is wrapped are classified, so a member a pass assigns on its view is not.
 */
function countingContext(ctx: ResolutionContext, reads: SynthesisReads, onCall: (member: string, addresses: Address[]) => void): ResolutionContext {
  const observed = new Set(Object.keys(ctx).filter((member) =>
    !Object.hasOwn(OBSERVER_ANSWERED, member) && typeof (ctx as unknown as Record<string, unknown>)[member] === 'function'));
  let pending: { member: string; answer: unknown } | undefined;
  const found: Address[] = [];
  const spy: ResolutionReadCapture = {
    read(kind: string, key: string) { found.push([kind, key]); },
    readHierarchy(kind: string, key: string) { found.push([kind, key]); },
    captureMemo<T>(_memo: object, _key: string, run: () => T): T { return run(); },
    replayMemo() {},
  };
  const stub = new Proxy({} as ResolutionContext, {
    get: (_target, member) => (pending && member === pending.member ? () => pending?.answer : undefined),
  });
  const classifier = observeResolutionContext(stub, spy) as unknown as Record<string, Method>;
  const classify = (member: string, args: unknown[], answer: unknown): Address[] => {
    if (member === 'getDeclarationFiles') return [['ambient', 'declaration-files']];
    found.length = 0;
    pending = { member, answer };
    try {
      classifier[member]!(...args);
    } finally {
      pending = undefined;
    }
    return [...found];
  };
  const wrappers = new Map<string, { value: Method; wrapper: Method }>();
  return new Proxy(ctx, {
    get(target, member) {
      const value: unknown = Reflect.get(target, member, target);
      if (typeof member !== 'string' || typeof value !== 'function') return value;
      if (!observed.has(member) && member !== 'getDeclarationFiles') return value;
      const known = wrappers.get(member);
      if (known?.value === value) return known.wrapper;
      const method = value as Method;
      const wrapper: Method = (...args) => {
        const answer = method.apply(target, args);
        if (!reads.recording) onCall(member, classify(member, args, answer));
        return answer;
      };
      wrappers.set(member, { value: method, wrapper });
      return wrapper;
    },
  });
}

/** `view` with its `ctx` and `queries` counting the pass's whole-population reads in `phase`. */
function countingView(pass: string, phase: Phase, view: CapturedView): CapturedView {
  const onCall = (member: string, addresses: Address[]) => count(pass, phase, member, addresses);
  return {
    ...view,
    ctx: countingContext(view.ctx, view.reads, onCall),
    queries: countingQueries(view.queries, view.reads, onCall),
  };
}

/** The evaluator with its partitioner's `evaluate` and `candidates` counted; an evaluator without a partitioner is returned as it is. */
export function countingWholeScans<E extends SynthPassEvaluator>(evaluator: E): E {
  const partitioner = evaluator.partitioner;
  if (!partitioner) return evaluator;
  const counted: SynthPartitioner = {
    candidates: (change, view) => partitioner.candidates(change, countingView(evaluator.pass, 'candidates', view)),
    evaluate: (selection: SynthesisSelection, view, emit, onYield) =>
      partitioner.evaluate(selection, countingView(evaluator.pass, 'evaluate', view), emit, onYield),
  };
  return { ...evaluator, partitioner: counted };
}

/** Each entry counted by {@link countingWholeScans}. */
export function countingWholeScansOf<E extends SynthPassEvaluator>(entries: Readonly<Record<string, E>>): Record<string, E> {
  return Object.fromEntries(Object.entries(entries).map(([pass, evaluator]) => [pass, countingWholeScans(evaluator)]));
}
