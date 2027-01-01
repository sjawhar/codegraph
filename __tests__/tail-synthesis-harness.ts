/**
 * Shared capture tests for the c4 evaluators (INFRA-6812 R9, D6, PR c4; wave B
 * tests 1a-1d). `describeTailPassCapture(pass)` runs them for the pass's
 * `TAIL_EVALUATORS` entry, looked up at run time (a missing entry fails), on the
 * pass's fixture (`TAIL_PASS_FIXTURES[pass]`) in a fresh index and on its meeting
 * edit in a second fresh index, with every read captured:
 *  1a. `evaluateAll` throws no `UncapturedQueryError`, and its edges are the
 *      legacy run's (the pass's `SYNTH_PASSES` entry) on the same index, in order;
 *      for a pass whose proposals are ordered (two keys can propose one pair),
 *      the first proposal of each pair is the legacy run's edge, in order, and
 *      holds the lowest ordinal of that pair's proposals;
 *  1b. for each key of the domain, `evaluate` of that key alone (fresh reads,
 *      with the base's stored reads as `priorReads` and, on the meeting index,
 *      the edit as `change`) emits the edges `evaluateAll` emitted for it and
 *      records the same reads;
 *      on the meeting index, a base key the edit removed emits nothing and
 *      still records a read (the one that sees it come back), or, for a channel
 *      evaluator, records no read, as a fresh index holds none for it;
 *      1b also runs on the creating edit when the pass names one;
 *  1c. no key's partition holds a whole-domain read (design rule 2), and each
 *      holds at least one read (an item that reads past the view records none);
 *  1d. every key the edit creates (in the edited index's domain and not in the
 *      base's) is among `candidates(change, view)`, with `change` built from the
 *      two indexes. An edit that creates no key makes 1d UNKNOWN (it fails): a
 *      pass whose meeting edit creates none names a `creatingEdit`.
 * The evaluator must be a `PartitionedEvaluator` (tail-synthesis/partitioned.ts):
 * the tests read its keys through its `domain(view)`.
 */
import { afterAll, beforeAll, describe, expect, test as vitestTest } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import * as synthesisPassEvaluators from '../src/resolution/synthesis-pass-evaluators';
import {
  DOMAIN_PARTITION,
  RECEIPT_PARTITION,
  type CapturedView,
  type SynthesisChange,
  type SynthesisProposalEmit,
  type SynthesisSelection,
} from '../src/resolution/synthesis-pass-evaluators';
import { captureQueries, UncapturedQueryError } from '../src/resolution/synthesis-queries';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { TAIL_EVALUATORS } from '../src/resolution/tail-synthesis/evaluators';
import {
  DEFAULT_SYNTH_PASS_VERSION_STAND_IN,
  TAIL_SYNTH_PASS_BOUNDARY,
  TAIL_SYNTH_PASS_VERSION,
  type PartitionedEvaluator,
} from '../src/resolution/tail-synthesis/partitioned';
import type { ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import type { Edge, Node } from '../src/types';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';

/** A project tree: path to text, or null to delete the file. */
export type Files = Record<string, string | null>;

/** The file the pass table adds to every fixture for its unrelated edit (shared-synthesis-pass-fixtures-tail.test.ts). */
export const UNRELATED: Files = { 'zz_unrelated/other.py': 'def other():\n    return 1\n' };

/** A fresh index of a project tree. */
export interface FixtureIndex {
  readonly files: Readonly<Record<string, string>>;
  readonly queries: QueryBuilder;
  readonly ctx: ResolutionContext;
  close(): void;
}

/** `files` over `base`: a null entry deletes the file. */
export function applyEdit(base: Files, edit: Files): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [file, text] of Object.entries({ ...base, ...edit })) if (text !== null) files[file] = text;
  return files;
}

/** Index `files` fresh in a temporary root; `close` closes the index and removes the root. */
export async function fixtureIndex(files: Record<string, string>): Promise<FixtureIndex> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tail-capture-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const cg = await CodeGraph.init(root, { silent: true });
  const close = () => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    await cg.indexAll();
    const internal = cg as unknown as { queries: QueryBuilder; resolver: { getResolutionContext(): ResolutionContext } };
    return { files, queries: internal.queries, ctx: internal.resolver.getResolutionContext(), close };
  } catch (error) {
    close();
    throw error;
  }
}

/** The pass's `TAIL_EVALUATORS` entry, looked up at run time: a missing entry fails. */
export function tailEvaluator(pass: string): PartitionedEvaluator {
  const evaluator = TAIL_EVALUATORS[pass];
  if (!evaluator) throw new Error(`no TAIL_EVALUATORS entry for ${pass}`);
  const partitioned = evaluator as Partial<PartitionedEvaluator>;
  if (typeof partitioned.domain !== 'function' || !partitioned.partitioner) {
    throw new Error(`${pass}: its TAIL_EVALUATORS entry is not a PartitionedEvaluator (no domain or no partitioner)`);
  }
  return evaluator as PartitionedEvaluator;
}

/** A view of `index` whose reads are recorded in a fresh `SynthesisReads`. */
export function capturingView(index: FixtureIndex, pass: string): CapturedView {
  const reads = new SynthesisReads(TAIL_SYNTH_PASS_BOUNDARY, pass);
  return { reads, ctx: reads.context(index.ctx), queries: captureQueries(index.queries, reads) };
}

/** What one evaluator call emitted, with the reads it recorded. */
export interface Evaluation {
  readonly emits: SynthesisProposalEmit[];
  readonly reads: SynthesisReads;
}

const noYield = async (): Promise<void> => {};

/** `evaluateAll` of the evaluator over `index`, captured. */
export async function evaluateAllCaptured(evaluator: PartitionedEvaluator, index: FixtureIndex): Promise<Evaluation> {
  const view = capturingView(index, evaluator.pass);
  const emits: SynthesisProposalEmit[] = [];
  await evaluator.evaluateAll(view, (emit) => emits.push(emit), noYield);
  return { emits, reads: view.reads };
}

/** A change that touches nothing, for an `evaluate` whose selection is given. */
const NO_CHANGE: SynthesisChange = { changedFiles: [], changedNodes: [], touched: [] };

/** The stored reads a scoped run starts from: an earlier evaluation's reads, and the edit since it. */
export interface PriorRun {
  readonly reads: SynthesisReads;
  readonly change: SynthesisChange;
}

/**
 * `evaluate` of the evaluator over `partitions` of `index`, captured in fresh
 * reads. With `prior`, `selection.priorReads(p)` gives the reads `prior.reads`
 * recorded for `p` and `selection.change` is `prior.change`, as a scoped sync
 * gives them to a channel pass; without it, no stored read and no change.
 */
export async function evaluateCaptured(
  evaluator: PartitionedEvaluator,
  index: FixtureIndex,
  partitions: readonly string[],
  prior?: PriorRun,
): Promise<Evaluation> {
  const view = capturingView(index, evaluator.pass);
  const emits: SynthesisProposalEmit[] = [];
  const selection: SynthesisSelection = {
    partitions: new Set(partitions),
    change: prior?.change ?? NO_CHANGE,
    priorReads: (partition) => prior?.reads.reads(partition).map((read) => ({ kind: read.lookupKind, key: read.lookupKey })) ?? [],
  };
  await evaluator.partitioner.evaluate(selection, view, (emit) => emits.push(emit), noYield);
  return { emits, reads: view.reads };
}

/** The evaluator's domain keys over `index`, read through a fresh capturing view. */
export function domainKeys(evaluator: PartitionedEvaluator, index: FixtureIndex): string[] {
  return evaluator.domain(capturingView(index, evaluator.pass));
}

/** The pass's legacy run: its `SYNTH_PASSES` entry, found by name, over `index` uncaptured. */
export async function legacyRun(pass: string, index: FixtureIndex): Promise<Edge[]> {
  const def = SYNTH_PASSES.find((p) => p.name === pass);
  if (!def) throw new Error(`no SYNTH_PASSES entry ${pass}`);
  return def.run(index.queries, index.ctx, noYield);
}

/**
 * A read of the whole domain (design rule 2), which no key's partition may hold:
 * a kind or language enumeration (`node-kind`, `language-kind`), or a read with
 * the empty key (`source-order ''`, the indexed set, and the other whole-set reads).
 */
export function wholeDomainRead(read: Pick<DerivedRead, 'lookupKind' | 'lookupKey'>): boolean {
  return read.lookupKind === 'node-kind' || read.lookupKind === 'language-kind' || read.lookupKey === '';
}

/** One partition's reads as sorted text. */
export function readSet(reads: SynthesisReads, partition: string): string[] {
  return reads.reads(partition).map((read) => JSON.stringify([read.lookupKind, read.lookupKey, read.empty])).sort();
}

/** The first proposal of each (source, target) pair, in emit order: the one the legacy run's first-seen pair keeps. */
function firstOfEachPair(emits: readonly SynthesisProposalEmit[]): SynthesisProposalEmit[] {
  const seen = new Set<string>();
  return emits.filter((emit) => {
    const pair = JSON.stringify([emit.source, emit.target]);
    if (seen.has(pair)) return false;
    seen.add(pair);
    return true;
  });
}

/** The emits of one partition, as their edges in order. */
function edgesOf(emits: readonly SynthesisProposalEmit[], partition: string): Edge[] {
  return emits.filter((emit) => emit.partition === partition).map((emit) => emit.edge);
}

/** A node row without the time it was written, which differs between two indexes of the same text. */
function rowText(node: Node): string {
  const { updatedAt: _updatedAt, ...row } = node;
  return JSON.stringify(row);
}

/**
 * The change from `before` to `after`: files whose text differs or that exist in
 * one only, and the old and new rows of nodes that differ or exist in one only.
 */
export function indexChange(before: FixtureIndex, after: FixtureIndex): SynthesisChange {
  const changedFiles = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter((file) => before.files[file] !== after.files[file])
    .sort();
  const rows = (index: FixtureIndex) => new Map(index.queries.getAllNodes().map((node) => [node.id, node]));
  const old = rows(before);
  const next = rows(after);
  const changedNodes: Node[] = [];
  for (const [id, node] of old) if (!next.has(id) || rowText(next.get(id)!) !== rowText(node)) changedNodes.push(node);
  for (const [id, node] of next) if (!old.has(id) || rowText(old.get(id)!) !== rowText(node)) changedNodes.push(node);
  return { changedFiles, changedNodes, touched: [] };
}

/** The keys in `after`'s domain and not in `before`'s. */
export function createdKeys(evaluator: PartitionedEvaluator, before: FixtureIndex, after: FixtureIndex): string[] {
  const old = new Set(domainKeys(evaluator, before));
  return domainKeys(evaluator, after).filter((key) => !old.has(key));
}

/** c3's default evaluator version when c3 exports it, else the stand-in partitioned.ts declares. */
export function defaultSynthPassVersion(): number {
  const exported = (synthesisPassEvaluators as unknown as Record<string, unknown>).DEFAULT_SYNTH_PASS_VERSION;
  return typeof exported === 'number' ? exported : DEFAULT_SYNTH_PASS_VERSION_STAND_IN;
}

export interface TailPassCaptureOptions {
  /** For 1d: an edit over the fixture that creates a key, for a pass whose meeting edit creates none. */
  readonly creatingEdit?: Files;
  /**
   * For 1c: lookup kinds whose one address has the empty key (a single global
   * lookup, not an enumeration of the domain) that a key's partition may read,
   * each by a lead's ruling: arkuiEmitter's named buckets read `workspace-set`,
   * their scope. Default none.
   */
  readonly keyPartitionGlobals?: readonly string[];
  /**
   * A fixture other than the pass's `TAIL_PASS_FIXTURES` entry (a shape that
   * fixture lacks), named in the describe title. Default the pass's entry.
   */
  readonly fixture?: { readonly label: string; readonly files: Files; readonly meetingEdit: Files };
  /**
   * The tests of this describe that are expected reds (expected-red.ts), by
   * title; the describe then also registers the file's table test, so a file
   * that passes it holds no other expected-red table. Default none.
   */
  readonly expectedRed?: ExpectedRedTable;
}

const HOOK_MS = 120_000;
const TEST_MS = 60_000;

/** Tests 1a-1d (and the entry's version) for one pass's `TAIL_EVALUATORS` entry. */
export function describeTailPassCapture(pass: string, options: TailPassCaptureOptions = {}): void {
  const test = options.expectedRed ? expectedRedTest(options.expectedRed) : vitestTest;
  if (options.expectedRed) expectedRedTableTest(options.expectedRed);
  describe(options.fixture ? `${pass} evaluator capture (${options.fixture.label})` : `${pass} evaluator capture`, () => {
    const fixture = options.fixture ?? TAIL_PASS_FIXTURES[pass];
    type IndexName = 'base' | 'meeting' | 'creating';
    const indexes: Partial<Record<IndexName, FixtureIndex>> = {};
    const index = (name: IndexName): FixtureIndex => {
      const built = indexes[name];
      if (!built) throw new Error(`${pass}: the ${name} index was not built`);
      return built;
    };

    /**
     * The keys 1b and 1c check on an index: its domain, and on an edited index
     * also the base's keys the edit removed (`gone`), which `evaluate` still runs.
     * None at all is UNKNOWN.
     */
    const keysOf = (evaluator: PartitionedEvaluator, name: IndexName): { keys: string[]; gone: string[] } => {
      const keys = domainKeys(evaluator, index(name));
      const present = new Set(keys);
      const gone = name === 'base' ? [] : domainKeys(evaluator, index('base')).filter((key) => !present.has(key));
      if (keys.length + gone.length === 0) throw new Error(`UNKNOWN: ${pass} has no domain key on the ${name} index`);
      return { keys, gone };
    };

    /** The base's stored reads, with the edit from the base to index `name` (none on the base). */
    const priorRun = async (evaluator: PartitionedEvaluator, name: IndexName): Promise<PriorRun> => ({
      reads: (await evaluateAllCaptured(evaluator, index('base'))).reads,
      change: name === 'base' ? NO_CHANGE : indexChange(index('base'), index(name)),
    });

    /**
     * 1b on index `name`: `evaluate` of each key alone, from the base's stored reads
     * and the edit from the base (as a scoped sync gives them), emits and reads what
     * `evaluateAll` on `name` did for the key; a key the edit removed emits nothing.
     */
    const scopedRunMatches = async (name: IndexName): Promise<void> => {
      const evaluator = tailEvaluator(pass);
      const all = await evaluateAllCaptured(evaluator, index(name));
      const { keys, gone } = keysOf(evaluator, name);
      const prior = await priorRun(evaluator, name);
      for (const key of keys) {
        const one = await evaluateCaptured(evaluator, index(name), [key], prior);
        expect(one.emits.map((emit) => emit.edge), `${pass} ${key}: edges`).toEqual(edgesOf(all.emits, key));
        expect(new Set(one.emits.map((emit) => emit.partition)), `${pass} ${key}: partitions`).toEqual(new Set(one.emits.length ? [key] : []));
        expect(readSet(one.reads, key), `${pass} ${key}: reads`).toEqual(readSet(all.reads, key));
        expect(readSet(one.reads, DOMAIN_PARTITION), `${pass} ${key}: evaluate reads no domain`).toEqual([]);
      }
      for (const key of gone) {
        const one = await evaluateCaptured(evaluator, index(name), [key], prior);
        expect(one.emits, `${pass} ${key}: a key that is gone emits nothing`).toEqual([]);
        if (evaluator.channel) {
          expect(readSet(one.reads, key), `${pass} ${key}: a channel that is gone reads nothing, as on a fresh index`).toEqual([]);
        } else {
          expect(readSet(one.reads, key).length, `${pass} ${key}: a key that is gone records the read that sees it come back`).toBeGreaterThan(0);
        }
      }
    };

    beforeAll(async () => {
      if (!fixture) throw new Error(`no tail fixture for ${pass}`);
      const base: Files = { ...fixture.files, ...UNRELATED };
      indexes.base = await fixtureIndex(applyEdit(base, {}));
      indexes.meeting = await fixtureIndex(applyEdit(base, fixture.meetingEdit));
      if (options.creatingEdit) indexes.creating = await fixtureIndex(applyEdit(base, options.creatingEdit));
    }, HOOK_MS);
    afterAll(() => {
      for (const built of Object.values(indexes)) built?.close();
    });

    test('its entry is a partitioned evaluator at the c4 version, not the default evaluator\'s', () => {
      const evaluator = tailEvaluator(pass);
      expect(evaluator.pass).toBe(pass);
      expect(evaluator.boundary).toBe(TAIL_SYNTH_PASS_BOUNDARY);
      expect(evaluator.version).toBe(TAIL_SYNTH_PASS_VERSION);
      expect(evaluator.version).not.toBe(defaultSynthPassVersion());
    });

    for (const name of ['base', 'meeting'] as const) {
      test(`1a (${name}): evaluateAll is captured and its edges are the legacy run's`, async () => {
        const evaluator = tailEvaluator(pass);
        let all: Evaluation;
        try {
          all = await evaluateAllCaptured(evaluator, index(name));
        } catch (error) {
          if (error instanceof UncapturedQueryError) throw new Error(`${pass}: uncaptured read ${error.member} (${error.reason})`);
          throw error;
        }
        const legacy = await legacyRun(pass, index(name));
        if (name === 'base') expect(legacy.length, `${pass}: the fixture emits the pass's edges`).toBeGreaterThan(0);
        const ordered = all.emits.some((emit) => emit.ordered);
        expect(all.emits.every((emit) => emit.ordered === ordered), `${pass}: every proposal is ordered, or none is`).toBe(true);
        if (ordered) {
          const winners = firstOfEachPair(all.emits);
          expect(winners.map((emit) => emit.edge)).toEqual(legacy);
          for (const winner of winners) {
            const rivals = all.emits.filter((emit) => emit.source === winner.source && emit.target === winner.target);
            expect(Math.min(...rivals.map((emit) => emit.ordinal)), `${pass} ${winner.source}>${winner.target}: the kept proposal has the lowest ordinal`).toBe(winner.ordinal);
            expect(rivals.filter((emit) => emit.ordinal === winner.ordinal), `${pass} ${winner.source}>${winner.target}: one proposal at the lowest ordinal`).toHaveLength(1);
          }
        } else {
          expect(all.emits.map((emit) => emit.edge)).toEqual(legacy);
        }
        const keys = new Set(domainKeys(evaluator, index(name)));
        for (const [i, emit] of all.emits.entries()) {
          expect(keys.has(emit.partition), `${emit.partition} is a domain key`).toBe(true);
          expect([RECEIPT_PARTITION, DOMAIN_PARTITION]).not.toContain(emit.partition);
          expect([emit.source, emit.target]).toEqual([emit.edge.source, emit.edge.target]);
          if (!ordered) expect(emit.ordinal).toBe(i);
        }
      }, TEST_MS);

      test(`1b (${name}): evaluate of one key emits and reads what evaluateAll did for it`, () => scopedRunMatches(name), TEST_MS);

      test(`1c (${name}): no key's partition reads the whole domain`, async () => {
        const evaluator = tailEvaluator(pass);
        const all = await evaluateAllCaptured(evaluator, index(name));
        const { keys, gone } = keysOf(evaluator, name);
        const partitions: Array<[string, DerivedRead[]]> = keys.map((key) => [key, all.reads.reads(key)]);
        // A channel that is gone reads nothing (1b checks it); a keyed item's gone key reads what would see it return.
        if (!evaluator.channel) {
          const prior = await priorRun(evaluator, name);
          for (const key of gone) partitions.push([key, (await evaluateCaptured(evaluator, index(name), [key], prior)).reads.reads(key)]);
        }
        for (const [key, reads] of partitions) {
          expect(reads.length, `${pass} ${key}: its partition records its reads`).toBeGreaterThan(0);
          const globals = new Set(options.keyPartitionGlobals ?? []);
          const whole = reads.filter((read) => wholeDomainRead(read) && !(read.lookupKey === '' && globals.has(read.lookupKind)));
          expect(whole.map((read) => [read.lookupKind, read.lookupKey]), `${pass} ${key}`).toEqual([]);
        }
      }, TEST_MS);
    }

    if (options.creatingEdit) {
      // The creating edit adds a key beside the existing ones: a scoped run of each
      // key from the base's reads and that edit must still match a fresh index.
      test('1b (creating): evaluate of one key emits and reads what evaluateAll did for it', () => scopedRunMatches('creating'), TEST_MS);

      test('its meeting edit creates no key, so 1d uses its creating edit', () => {
        expect(createdKeys(tailEvaluator(pass), index('base'), index('meeting'))).toEqual([]);
      }, TEST_MS);
    }

    const edited = options.creatingEdit ? 'creating' : 'meeting';
    test(`1d (${edited} edit): every key the edit creates is a candidate`, () => {
      const evaluator = tailEvaluator(pass);
      const created = createdKeys(evaluator, index('base'), index(edited));
      if (created.length === 0) throw new Error(`UNKNOWN: ${pass}'s ${edited} edit creates no key`);
      const change = indexChange(index('base'), index(edited));
      const candidates = new Set(evaluator.partitioner.candidates(change, capturingView(index(edited), pass)));
      expect(candidates.has(RECEIPT_PARTITION) || candidates.has(DOMAIN_PARTITION), 'no reserved partition').toBe(false);
      expect(created.filter((key) => !candidates.has(key)), `${pass}: created ${JSON.stringify(created)}, candidates ${JSON.stringify([...candidates])}`).toEqual([]);
    }, TEST_MS);
  });
}
