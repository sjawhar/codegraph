/**
 * Capture tests for the cppTemplateEdges evaluator (INFRA-6812 R9, D6, PR c4;
 * wave B tests 1a-1d, tail-synthesis-harness.ts). The fixture's meeting edit
 * changes the argument of an existing template, so it creates no key: the
 * creating edit adds a second template and instantiates it.
 *
 * Then scoped runs against a fresh index of the same tree: a pair two templates
 * both propose keeps its fresh winner when one of them runs again, and an edit
 * that changes the edges of an unchanged file (a new site of a template another
 * one is reached through, a new include edge) selects the keys it reaches and
 * no other.
 */
import { describe, expect, test } from 'vitest';
import type { SynthesisChange, SynthesisProposalEmit } from '../src/resolution/synthesis-pass-evaluators';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import {
  applyEdit,
  capturingView,
  describeTailPassCapture,
  domainKeys,
  evaluateAllCaptured,
  evaluateCaptured,
  fixtureIndex,
  indexChange,
  tailEvaluator,
  type Files,
  type FixtureIndex,
} from './tail-synthesis-harness';

const PASS = 'cppTemplateEdges';
const TEST_MS = 120_000;

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture(PASS, {
  creatingEdit: {
    'holder.h': lines(
      '#include "txn.h"',
      'template <typename Store>',
      'class Holder : public Store {',
      ' public:',
      '  void Keep(int k) { Store::Put(k); }',
      '};',
    ),
    'keep.cc': lines(
      '#include "holder.h"',
      'void Keep() { auto* h = new Holder<FancyTxn>(); h->Keep(2); }',
    ),
  },
});

/**
 * The registry's pair winner over the pass's proposals (the lowest ordinal keeps
 * the pair), each with the partition that holds it, as [partition, edge] text.
 */
function winners(emits: readonly SynthesisProposalEmit[]): string[] {
  const best = new Map<string, SynthesisProposalEmit>();
  for (const emit of emits) {
    const pair = `${emit.source}>${emit.target}`;
    const held = best.get(pair);
    if (!held || emit.ordinal < held.ordinal) best.set(pair, emit);
  }
  return [...best.values()].map((emit) => JSON.stringify([emit.partition, emit.edge])).sort();
}

/** An emit as `caller>target via parameter`, by qualified names. */
function named(index: FixtureIndex, emit: SynthesisProposalEmit): string {
  const name = (id: string) => index.queries.getNodeById(id)?.qualifiedName ?? id;
  return `${name(emit.source)}>${name(emit.target)} via ${String(emit.edge.metadata?.via)}`;
}

/** The winners of `winners` as `named` text. */
function namedWinners(index: FixtureIndex, emits: readonly SynthesisProposalEmit[]): string[] {
  const kept = new Set(winners(emits));
  return emits.filter((emit) => kept.has(JSON.stringify([emit.partition, emit.edge]))).map((emit) => named(index, emit)).sort();
}

const NO_CHANGE: SynthesisChange = { changedFiles: [], changedNodes: [], touched: [] };

const TXN_MAKE = lines(
  'class PlainTxn {',
  ' public:',
  '  static void Make() {}',
  '};',
  'class FancyTxn {',
  ' public:',
  '  static void Make() {}',
  '};',
);

/**
 * `Host::Both` calls `PlainTxn::Make` through the class's parameter `A` and
 * through its own parameter `B`: two keys propose one pair. `First` (in `a.h`,
 * first in path order) proposes its pair before both, so a run-order ordinal
 * would put the two proposals at 1 and 2 in a fresh run and at 0 in a scoped
 * run of either key alone.
 */
const DUPLICATE_PAIR: Files = {
  'txn.h': TXN_MAKE,
  'a.h': lines('#include "txn.h"', 'template <typename T>', 'struct First {', '  static void Go() { T::Make(); }', '};'),
  'host.h': lines(
    '#include "txn.h"',
    'template <typename A>',
    'class Host {',
    ' public:',
    '  template <typename B>',
    '  void Both() { A::Make(); B::Make(); }',
    '};',
  ),
  'use.cc': lines(
    '#include "a.h"',
    '#include "host.h"',
    'First<FancyTxn> first;',
    'void Run() {',
    '  Host<PlainTxn> h;',
    '  h.Both<PlainTxn>();',
    '}',
  ),
};

describe('cppTemplateEdges: a pair two templates propose', () => {
  test('keeps its fresh winner, the earlier reference in the caller, when either template runs again alone', async () => {
    const evaluator = tailEvaluator(PASS);
    const index = await fixtureIndex(applyEdit(DUPLICATE_PAIR, {}));
    try {
      const stored = await evaluateAllCaptured(evaluator, index);
      const both = stored.emits.filter((emit) => named(index, emit).startsWith('Host::Both>PlainTxn::Make '));
      expect(both.map((emit) => named(index, emit)), 'the pair is proposed through A and through B').toEqual([
        'Host::Both>PlainTxn::Make via A',
        'Host::Both>PlainTxn::Make via B',
      ]);
      expect(new Set(both.map((emit) => emit.partition)).size, 'by two keys').toBe(2);
      expect(namedWinners(index, stored.emits)).toEqual(['First::Go>FancyTxn::Make via T', 'Host::Both>PlainTxn::Make via A']);
      const fresh = winners(stored.emits);
      for (const key of domainKeys(evaluator, index)) {
        const rerun = await evaluateCaptured(evaluator, index, [key], { reads: stored.reads, change: NO_CHANGE });
        const kept = stored.emits.filter((emit) => emit.partition !== key);
        expect(winners([...kept, ...rerun.emits]), `${key} alone`).toEqual(fresh);
      }
    } finally {
      index.close();
    }
  }, TEST_MS);
});

/** The graph's edges that no synthesis pass made, as [source, target, kind] text. */
function graphEdges(index: FixtureIndex): Set<string> {
  const ids = index.queries.getAllNodes().map((node) => node.id);
  return new Set(index.queries.getOutgoingEdgesFrom(ids)
    .filter((edge) => (edge.metadata as { synthesizedBy?: unknown } | undefined)?.synthesizedBy === undefined)
    .map((edge) => JSON.stringify([edge.source, edge.target, edge.kind])));
}

/**
 * The stored reads an edit from `base` to `edited` touches, keyed as a read
 * records them (dependency-reads.ts, synthesis-queries.ts): each changed file's
 * text, presence and nodes; each changed node's id, name and qualified name;
 * and, unless `edges` is false, each end of each changed graph edge by kind
 * (an include edge is an `imports` edge between two file nodes).
 */
function touchedBy(base: FixtureIndex, edited: FixtureIndex, change: SynthesisChange, edges = true): (read: DerivedRead) => boolean {
  const touched = new Set<string>();
  const add = (kind: string, key: string) => touched.add(JSON.stringify([kind, key]));
  for (const file of change.changedFiles) for (const kind of ['source', 'path-exists', 'graph-file']) add(kind, file);
  for (const node of change.changedNodes) {
    add('node', node.id);
    add('name', node.name);
    add('qualified', node.qualifiedName);
  }
  if (edges) {
    const before = graphEdges(base);
    const after = graphEdges(edited);
    for (const text of [...before].filter((e) => !after.has(e)).concat([...after].filter((e) => !before.has(e)))) {
      const [source, target, kind] = JSON.parse(text) as [string, string, string];
      add('outgoing', JSON.stringify([source, kind]));
      add('incoming', JSON.stringify([target, kind]));
    }
  }
  return (read) => touched.has(JSON.stringify([read.lookupKind, read.lookupKey]));
}

interface ScopedRun {
  /** The base's keys whose stored reads the edit touches, each with those reads. */
  met: Record<string, string[]>;
  candidates: string[];
  selected: string[];
  scoped: string[];
  fresh: string[];
  freshNamed: string[];
}

/**
 * A scoped run for `edit` over `files` against a fresh index of the edited tree:
 * the base's keys whose stored reads the edit touches (`touchedBy`), plus
 * `candidates`, run with the base's reads as `priorReads`; every other key keeps
 * its stored proposals.
 */
async function scopedAgainstFresh(files: Files, edit: Files): Promise<ScopedRun> {
  const evaluator = tailEvaluator(PASS);
  const base = await fixtureIndex(applyEdit(files, {}));
  try {
    const edited = await fixtureIndex(applyEdit(files, edit));
    try {
      const stored = await evaluateAllCaptured(evaluator, base);
      const change = indexChange(base, edited);
      const touched = touchedBy(base, edited, change);
      const met: Record<string, string[]> = {};
      for (const key of domainKeys(evaluator, base)) {
        const hit = stored.reads.reads(key).filter(touched).map((read) => `${read.lookupKind} ${read.lookupKey}`);
        if (hit.length > 0) met[key] = hit;
      }
      const candidates = [...evaluator.partitioner.candidates(change, capturingView(edited, PASS))];
      const selected = [...new Set([...Object.keys(met), ...candidates])].sort();
      const rerun = selected.length ? (await evaluateCaptured(evaluator, edited, selected, { reads: stored.reads, change })).emits : [];
      const kept = stored.emits.filter((emit) => !selected.includes(emit.partition));
      const fresh = await evaluateAllCaptured(evaluator, edited);
      return {
        met, candidates, selected,
        scoped: winners([...kept, ...rerun]),
        fresh: winners(fresh.emits),
        freshNamed: namedWinners(edited, fresh.emits),
      };
    } finally {
      edited.close();
    }
  } finally {
    base.close();
  }
}

/**
 * One header, so no read of the base walks an include: `Mixin` is reached only
 * through `Outer`'s parameter, whose one site is in the header. `Other` is a
 * template of its own.
 */
const ONE_HEADER: Files = {
  'all.h': lines(
    'class PlainTxn {',
    ' public:',
    '  void Put(int k) {}',
    '};',
    'class FancyTxn {',
    ' public:',
    '  void Put(int k) {}',
    '};',
    'template <typename Txn>',
    'class Mixin : public Txn {',
    ' public:',
    '  void Add(int k) { Txn::Put(k); }',
    '};',
    'template <typename X>',
    'class Outer {',
    ' public:',
    '  Mixin<X> held;',
    '};',
    'Outer<PlainTxn> plain;',
    'template <typename T>',
    'class Other {',
    ' public:',
    '  void Go() { T::Put(1); }',
    '};',
    'Other<PlainTxn> other;',
  ),
};

describe('cppTemplateEdges: an edit that changes an unchanged file\'s edges', () => {
  test('a new site of a template another is reached through selects that one, and no other template', async () => {
    // later.cc is new: no stored read of the base names it, and Mixin::Add in
    // all.h gains FancyTxn::Put through Outer<FancyTxn>. Only candidates can
    // select Mixin: Outer's own code instantiates it with Outer's parameter.
    const run = await scopedAgainstFresh(ONE_HEADER, {
      'later.cc': lines('#include "all.h"', 'Outer<FancyTxn> fancy;'),
    });
    expect(run.freshNamed).toEqual(expect.arrayContaining(['Mixin::Add>FancyTxn::Put via Txn', 'Mixin::Add>PlainTxn::Put via Txn']));
    expect(Object.keys(run.met), 'no stored read names the new file').toEqual([]);
    expect(run.selected.filter((key) => /^class:Mixin@/.test(key)), 'Mixin is a candidate').toHaveLength(1);
    expect(run.selected.filter((key) => /^class:Other@/.test(key)), 'Other is no candidate').toEqual([]);
    expect(run.scoped).toEqual(run.fresh);
  }, TEST_MS);

  test('a new include edge meets the template whose site it makes visible, through its stored include read', async () => {
    // use.cc writes Mixin<FancyTxn> but sees no Mixin until bridge.h includes
    // mixin.h. use.cc and mixin.h are unchanged; the include edge into mixin.h
    // touches the read Mixin's partition made of mixin.h's includers.
    const run = await scopedAgainstFresh({
      'txn.h': lines('class FancyTxn {', ' public:', '  void Put(int k) {}', '};'),
      'mixin.h': lines(
        '#include "txn.h"',
        'template <typename Txn>',
        'class Mixin : public Txn {',
        ' public:',
        '  void Add(int k) { Txn::Put(k); }',
        '};',
      ),
      'bridge.h': lines('#include "txn.h"'),
      'use.cc': lines('#include "bridge.h"', 'void Run() { auto* m = new Mixin<FancyTxn>(); m->Add(1); }'),
    }, {
      'bridge.h': lines('#include "txn.h"', '#include "mixin.h"'),
    });
    expect(run.freshNamed).toEqual(['Mixin::Add>FancyTxn::Put via Txn']);
    const mixin = Object.keys(run.met).filter((key) => /^class:Mixin@/.test(key));
    expect(mixin, 'Mixin is met').toHaveLength(1);
    expect(run.met[mixin[0]!]!.some((read) => read.startsWith('incoming ')), `Mixin is met through an include read: ${JSON.stringify(run.met)}`).toBe(true);
    expect(run.scoped).toEqual(run.fresh);
  }, TEST_MS);
});
