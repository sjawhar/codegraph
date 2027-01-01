/**
 * Tests for the c4 channel evaluators (INFRA-6812 R9, D6, PR c4; design rule 5):
 * arkuiEmitter, erlangBehaviourEdges and nixOptionEdges.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Edge } from '../src/types';
import { describeTailPassCapture, fixtureIndex, legacyRun, type FixtureIndex } from './tail-synthesis-harness';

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
