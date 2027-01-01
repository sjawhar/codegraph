/**
 * Tests for the c4 channel evaluators (INFRA-6812 R9, D6, PR c4; design rule 5):
 * arkuiEmitter, erlangBehaviourEdges and nixOptionEdges.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { SynthesisProposalEmit } from '../src/resolution/synthesis-pass-evaluators';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import type { Edge } from '../src/types';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import {
  applyEdit,
  capturingView,
  describeTailPassCapture,
  domainKeys,
  evaluateAllCaptured,
  evaluateCaptured,
  fixtureIndex,
  indexChange,
  legacyRun,
  tailEvaluator,
  type Files,
  type FixtureIndex,
} from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

/**
 * Two named buckets that give the same pair: `Dispatcher::fire` emits `Keys.Y`
 * then `Keys.X`, and `Handler::listen` subscribes to both. Bucket `Keys.X`'s
 * first emit is in another method's file (First.ets, which comes first in path
 * order), and bucket `Keys.Y`'s only emit is in `fire`.
 */
const DUPLICATE_PAIR_FILES: Record<string, string> = {
  'entry/src/main/ets/a/First.ets': lines(
    "import emitter from '@ohos.events.emitter';",
    'export class Keys {',
    "  static readonly X: string = 'x';",
    "  static readonly Y: string = 'y';",
    '}',
    'export class First {',
    '  fireX(): void {',
    '    emitter.emit(Keys.X);',
    '  }',
    '}',
  ),
  'entry/src/main/ets/b/Both.ets': lines(
    "import emitter from '@ohos.events.emitter';",
    'export class Dispatcher {',
    '  fire(): void {',
    '    emitter.emit(Keys.Y);',
    '    emitter.emit(Keys.X);',
    '  }',
    '}',
    'export class Handler {',
    '  listen(): void {',
    '    emitter.on(Keys.X, () => {});',
    '    emitter.on(Keys.Y, () => {});',
    '  }',
    '}',
  ),
};

/** An edge as (source name, target name, event, line, registeredAt). */
function described(index: FixtureIndex, edge: Edge): [string, string, unknown, number | undefined, unknown] {
  const name = (id: string) => index.queries.getNodeById(id)?.name ?? id;
  const metadata = (edge.metadata ?? {}) as Record<string, unknown>;
  return [name(edge.source), name(edge.target), metadata.event, edge.line, metadata.registeredAt];
}

describe('arkuiEmitter orders each edge by its own emit site', () => {
  let index: FixtureIndex | undefined;
  beforeAll(async () => {
    index = await fixtureIndex(DUPLICATE_PAIR_FILES);
  }, 120_000);
  afterAll(() => index?.close());

  test('a pair two buckets give is kept from the earlier emit site in its source method', async () => {
    const built = index!;
    const edges = (await legacyRun('arkuiEmitter', built)).map((edge) => described(built, edge));
    expect(edges).toEqual([
      ['fireX', 'listen', 'Keys.X', 8, 'entry/src/main/ets/b/Both.ets:10'],
      ['fire', 'listen', 'Keys.Y', 4, 'entry/src/main/ets/b/Both.ets:11'],
    ]);
  }, 60_000);
});

describeTailPassCapture('arkuiEmitter', {
  // The meeting edit renames the publishing method inside the one bucket; a new
  // file with its own numeric bucket creates a key.
  creatingEdit: {
    'entry/src/main/ets/common/Toast.ets': lines(
      "import emitter from '@ohos.events.emitter';",
      'export class Toast {',
      '  show(): void {',
      '    emitter.emit({ eventId: 7 });',
      '  }',
      '  onShow(): void {',
      '    emitter.on({ eventId: 7 }, () => {});',
      '  }',
      '}',
    ),
  },
  // A named bucket's partition reads the workspace set (its scope), so a
  // manifest edit meets it (C4Lead3's ruling on workspace edits).
  keyPartitionGlobals: ['workspace-set'],
});

describeTailPassCapture('erlangBehaviourEdges', {
  // The meeting edit drops worker_a's -behaviour: the callback's key stays. A
  // new behaviour with its own callback and dispatch creates one.
  creatingEdit: {
    'src/pool_behaviour.erl': lines(
      '-module(pool_behaviour).',
      '',
      '-callback start_pool(Size :: integer()) -> ok.',
      '',
      '-export([run/1]).',
      '',
      'run(Mod) ->',
      '    Mod:start_pool(1).',
    ),
  },
});

describeTailPassCapture('nixOptionEdges', {
  // The meeting edit renames the written agent inside channel launchd.user. A
  // new module that declares and writes services.skhd creates channel services.skhd.
  creatingEdit: {
    'modules/skhd.nix': lines(
      '{ config, lib, ... }:',
      '{',
      '  options.services.skhd.enable = lib.mkOption {',
      '    type = lib.types.bool;',
      '    default = false;',
      '  };',
      '  config = {',
      '    services.skhd.enable = true;',
      '  };',
      '}',
    ),
  },
});

/**
 * The workspace manifests `getWorkspacePackages` reads, whose edit can move a
 * named bucket's scope. The touched set below follows c3's file-edit lookups
 * (shared/replay-dependency-selection.ts): a changed file touches its `source`
 * and `graph-file`, and a changed `package.json` also touches `workspace-set`.
 */
const WORKSPACE_MANIFEST = /(?:^|\/)package\.json$/;

/**
 * The registry's pair winner over one pass's proposals (the lowest ordinal keeps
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

/** The event of each winner's edge. */
const events = (kept: readonly string[]): unknown[] =>
  kept.map((winner) => (JSON.parse(winner) as [string, Edge])[1].metadata?.event);

/**
 * A scoped run of `pass` for `edit` over `files`, against a fresh index of the
 * edited tree: the base's keys whose stored reads the edit touches, plus
 * `candidates`, are evaluated with the base's reads as `priorReads`; every other
 * key keeps its stored proposals. `base` is the fresh winners before the edit.
 */
async function scopedAgainstFresh(
  pass: string,
  files: Files,
  edit: Files,
): Promise<{ selected: string[]; scoped: string[]; fresh: string[]; base: string[] }> {
  const evaluator = tailEvaluator(pass);
  const base = await fixtureIndex(applyEdit(files, {}));
  try {
    const edited = await fixtureIndex(applyEdit(files, edit));
    try {
      const stored = await evaluateAllCaptured(evaluator, base);
      const change = indexChange(base, edited);
      const changed = new Set(change.changedFiles);
      const manifest = change.changedFiles.some((file) => WORKSPACE_MANIFEST.test(file));
      const touched = (read: DerivedRead): boolean =>
        ((read.lookupKind === 'source' || read.lookupKind === 'graph-file') && changed.has(read.lookupKey)) ||
        (read.lookupKind === 'workspace-set' && manifest);
      const met = domainKeys(evaluator, base).filter((key) => stored.reads.reads(key).some(touched));
      const candidates = [...evaluator.partitioner.candidates(change, capturingView(edited, pass))];
      const selected = [...new Set([...met, ...candidates])].sort();
      const rerun = selected.length ? (await evaluateCaptured(evaluator, edited, selected, { reads: stored.reads, change })).emits : [];
      const kept = stored.emits.filter((emit) => !selected.includes(emit.partition));
      const fresh = await evaluateAllCaptured(evaluator, edited);
      return { selected, scoped: winners([...kept, ...rerun]), fresh: winners(fresh.emits), base: winners(stored.emits) };
    } finally {
      edited.close();
    }
  } finally {
    base.close();
  }
}

describe('arkuiEmitter scoped runs keep parity with a fresh index', () => {
  test('a duplicate pair keeps the fresh winner when only one of its buckets re-runs', async () => {
    // First.ets loses its emit: bucket Keys.X re-runs (its stored reads hold
    // First.ets), bucket Keys.Y keeps its stored proposal. Both give
    // fire -> listen; the fresh index keeps Keys.Y's, from fire's earlier emit.
    const run = await scopedAgainstFresh('arkuiEmitter', DUPLICATE_PAIR_FILES, {
      'entry/src/main/ets/a/First.ets': lines(
        "import emitter from '@ohos.events.emitter';",
        'export class Keys {',
        "  static readonly X: string = 'x';",
        "  static readonly Y: string = 'y';",
        '}',
        'export class First {',
        '  fireX(): void {',
        '  }',
        '}',
      ),
    });
    expect(run.selected).toEqual(['bucket:name::Keys.X']);
    expect(events(run.fresh)).toEqual(['Keys.Y']);
    expect(run.scoped).toEqual(run.fresh);
  }, 120_000);

  test('a workspace manifest edit that moves a named bucket to a new scope', async () => {
    // The edit declares feature/cart as a module: the bucket's key moves from
    // scope '' to scope feature/cart. An oh-package.json5 edit touches no
    // workspace-set in c3's lookups, so only candidates can select both keys.
    const bus = lines(
      "import emitter from '@ohos.events.emitter';",
      'export class Bus {',
      '  subscribe(): void {',
      '    emitter.on(CartEvents.ADD, () => {});',
      '  }',
      '  publish(): void {',
      '    emitter.emit(CartEvents.ADD);',
      '  }',
      '}',
    );
    const files: Files = {
      'entry/oh-package.json5': '{\n  "name": "entry",\n  "dependencies": {}\n}\n',
      'entry/src/main/ets/pages/Index.ets': lines('@Entry', '@Component', 'struct Index {', '  build() {', '  }', '}'),
      'feature/cart/oh-package.json5': '{\n  "name": "cart",\n  "main": "Index.ets"\n}\n',
      'feature/cart/Index.ets': "export { Bus } from './src/main/ets/Bus';\n",
      'feature/cart/src/main/ets/Bus.ets': bus,
    };
    const run = await scopedAgainstFresh('arkuiEmitter', files, {
      'entry/oh-package.json5': '{\n  "name": "entry",\n  "dependencies": {\n    "cart": "file:../feature/cart"\n  }\n}\n',
    });
    expect(run.selected).toEqual(expect.arrayContaining(['bucket:name::CartEvents.ADD', 'bucket:name:feature/cart:CartEvents.ADD']));
    expect(run.fresh.map((winner) => JSON.parse(winner)[0])).toEqual(['bucket:name:feature/cart:CartEvents.ADD']);
    expect(run.scoped).toEqual(run.fresh);
  }, 120_000);
});

describe('erlangBehaviourEdges scoped runs keep parity with a fresh index', () => {
  test('a new behaviour that declares the same callback name/arity unlinks the unchanged dispatch', async () => {
    // worker_behaviour declares handle_thing/1 and dispatches it, and worker_a
    // implements it. A new file declares handle_thing/1 in a second behaviour:
    // exactly one behaviour no longer declares it, so a fresh index drops
    // dispatch -> worker_a:handle_thing although neither file changed. The new
    // behaviour comes after worker_behaviour in path order, so a rule of "the
    // first behaviour wins" would keep the edge. The new -callback is a site of
    // cb:handle_thing/1, so candidates select that key and the keyed run's pool
    // holds the new file beside the key's stored files.
    const run = await scopedAgainstFresh('erlangBehaviourEdges', TAIL_PASS_FIXTURES.erlangBehaviourEdges!.files, {
      'src/worker_pool_behaviour.erl': lines(
        '-module(worker_pool_behaviour).',
        '',
        '-callback handle_thing(Req :: term()) -> ok.',
      ),
    });
    // Guard: the edit changes the unchanged files' edges in a fresh index.
    expect(run.base.map((winner) => (JSON.parse(winner) as [string, Edge])[1].metadata?.via)).toEqual(['worker_behaviour:handle_thing/1']);
    expect(run.fresh).toEqual([]);
    expect(run.scoped).toEqual(run.fresh);
    expect(run.selected).toEqual(['cb:handle_thing/1']);
  }, 120_000);
});
