/**
 * Capture tests for the cppTemplateEdges evaluator (INFRA-6812 R9, D6, PR c4;
 * wave B tests 1a-1d, tail-synthesis-harness.ts). The fixture's meeting edit
 * changes the argument of an existing template, so it creates no key: the
 * creating edit adds a second template and instantiates it.
 *
 * Then a scoped run against a fresh index of the same tree: a pair two
 * templates both propose keeps its fresh winner when one of them runs again.
 */
import { describe, expect, test } from 'vitest';
import type { SynthesisChange, SynthesisProposalEmit } from '../src/resolution/synthesis-pass-evaluators';
import {
  applyEdit,
  describeTailPassCapture,
  domainKeys,
  evaluateAllCaptured,
  evaluateCaptured,
  fixtureIndex,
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
