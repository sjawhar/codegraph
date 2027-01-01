/**
 * Capture tests for the c4 channel evaluators of channel-jvm.ts (INFRA-6812 R9,
 * D6, PR c4; wave B tests 1a-1d, tail-synthesis-harness.ts). Each fixture's
 * meeting edit renames a method inside an existing channel, so it creates no
 * channel: each pass names a creating edit for test 1d, a site of a new channel.
 * A pass whose proposals are ordered also runs on a fixture where two channels
 * propose one pair.
 */
import { expect, test } from 'vitest';
import type { SynthesisChange, SynthesisProposalEmit } from '../src/resolution/synthesis-pass-evaluators';
import {
  describeTailPassCapture,
  evaluateAllCaptured,
  evaluateCaptured,
  fixtureIndex,
  legacyRun,
  tailEvaluator,
} from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

const NO_CHANGE: SynthesisChange = { changedFiles: [], changedNodes: [], touched: [] };

describeTailPassCapture('springEdges', {
  creatingEdit: {
    'shop/OrderService.java': lines(
      'package shop;',
      'import org.springframework.context.ApplicationEventPublisher;',
      'class OrderService {',
      '    private ApplicationEventPublisher publisher;',
      '    void ship() {',
      '        publisher.publishEvent(new OrderShippedEvent());',
      '    }',
      '    void refund() {',
      '        publisher.publishEvent(new RefundIssuedEvent());',
      '    }',
      '}',
    ),
    'shop/RefundListener.java': lines(
      'package shop;',
      'import org.springframework.context.event.EventListener;',
      'class RefundListener {',
      '    @EventListener',
      '    public void onRefund(RefundIssuedEvent event) { }',
      '}',
    ),
  },
});

/**
 * On `files`, two channels of `pass` propose one (source, target) pair, exactly
 * once: the channels `partitions`. The proposal with the lower ordinal is the
 * edge the legacy run keeps (its `via` is `via`, the channel of the earlier
 * site), the first proposal of each pair in emit order is the legacy run, and a
 * scoped run of either channel alone still proposes the pair with the same edge
 * and ordinal, so the registry keeps the legacy edge whichever channel re-runs.
 */
function testDuplicatePair(pass: string, files: Record<string, string>, partitions: string[], via: string): void {
  test(`${pass}: two channels propose one pair, and the legacy run's edge has the lower ordinal`, async () => {
    const index = await fixtureIndex(files);
    try {
      const evaluator = tailEvaluator(pass);
      const all = await evaluateAllCaptured(evaluator, index);
      const legacy = await legacyRun(pass, index);
      const byPair = new Map<string, SynthesisProposalEmit[]>();
      for (const emit of all.emits) {
        const pair = JSON.stringify([emit.source, emit.target]);
        byPair.set(pair, [...(byPair.get(pair) ?? []), emit]);
      }
      expect([...byPair.values()].map((emits) => emits.length), `${pass}: proposals per pair`).toContain(2);
      expect(byPair.size, `${pass}: the legacy run keeps one edge per pair`).toBe(legacy.length);
      const shared = [...byPair.values()].filter((emits) => emits.length > 1);
      expect(shared.map((emits) => emits.map((emit) => emit.partition).sort())).toEqual([[...partitions].sort()]);
      const rivals = shared[0]!;
      expect(rivals.every((emit) => emit.ordered)).toBe(true);
      const kept = rivals.reduce((low, emit) => (emit.ordinal < low.ordinal ? emit : low));
      expect((kept.edge.metadata as { via?: string } | undefined)?.via).toBe(via);
      expect(legacy.filter((edge) => edge.source === kept.source && edge.target === kept.target)).toEqual([kept.edge]);
      expect([...byPair.values()].map((emits) => emits[0]!.edge)).toEqual(legacy);
      for (const rival of rivals) {
        const one = await evaluateCaptured(evaluator, index, [rival.partition], { reads: all.reads, change: NO_CHANGE });
        const proposed = one.emits.filter((emit) => emit.source === rival.source && emit.target === rival.target);
        expect(proposed.map((emit) => [emit.edge, emit.ordinal]), `${pass} ${rival.partition}`).toEqual([[rival.edge, rival.ordinal]]);
      }
    } finally {
      index.close();
    }
  }, 120_000);
}

describeTailPassCapture('mediatrEdges', {
  creatingEdit: {
    'CountHandlers.cs': lines(
      'namespace Shop;',
      'using MediatR;',
      'using System.Threading;',
      'using System.Threading.Tasks;',
      'public record CountThingsQuery : IRequest<int>;',
      'public class CountThingsQueryHandler : IRequestHandler<CountThingsQuery, int> {',
      '    public Task<int> Handle(CountThingsQuery request, CancellationToken ct) => Task.FromResult(0);',
      '}',
    ),
    'CountController.cs': lines(
      'namespace Shop;',
      'using MediatR;',
      'using System.Threading.Tasks;',
      'public class CountController {',
      '    private readonly ISender _mediator;',
      '    public CountController(ISender mediator) { _mediator = mediator; }',
      '    public async Task Count() {',
      '        var n = await _mediator.Send(new CountThingsQuery());',
      '    }',
      '}',
    ),
  },
});

// PingHandler's first base-list type is PingA, so its first Handle (PingB's) is also PingA's
// handler: PingA and PingB both propose Ping -> Handle(PingB). Ping sends PingB first.
testDuplicatePair('mediatrEdges', {
  'Requests.cs': lines(
    'namespace Shop;',
    'using MediatR;',
    'public record PingA : IRequest<string>;',
    'public record PingB : IRequest<string>;',
  ),
  'Handlers.cs': lines(
    'namespace Shop;',
    'using MediatR;',
    'using System.Threading;',
    'using System.Threading.Tasks;',
    'public class PingHandler : IRequestHandler<PingA, string>, IRequestHandler<PingB, string> {',
    '    public Task<string> Handle(PingB request, CancellationToken ct) => Task.FromResult("b");',
    '    public Task<string> Handle(PingA request, CancellationToken ct) => Task.FromResult("a");',
    '}',
  ),
  'PingController.cs': lines(
    'namespace Shop;',
    'using MediatR;',
    'using System.Threading.Tasks;',
    'public class PingController {',
    '    private readonly ISender _mediator;',
    '    public PingController(ISender mediator) { _mediator = mediator; }',
    '    public async Task Ping() {',
    '        await _mediator.Send(new PingB());',
    '        await _mediator.Send(new PingA());',
    '    }',
    '}',
  ),
}, ['t:PingA', 't:PingB'], 'PingB');

describeTailPassCapture('laravelEdges', {
  creatingEdit: {
    'app/Listeners/ForgetSong.php': lines(
      '<?php',
      'namespace App\\Listeners;',
      'use App\\Events\\SongDeleted;',
      'class ForgetSong {',
      '    public function handle(SongDeleted $event): void {}',
      '}',
    ),
    'app/Services/Cleanup.php': lines(
      '<?php',
      'namespace App\\Services;',
      'use App\\Events\\SongDeleted;',
      'class Cleanup {',
      '    public function purge(int $id): void { event(new SongDeleted($id)); }',
      '}',
    ),
  },
});

// Scrobble's union handle listens to both events, and advance() dispatches both: TrackPlayed and
// TrackSkipped both propose advance -> handle. advance() dispatches TrackSkipped first.
testDuplicatePair('laravelEdges', {
  'app/Events/TrackPlayed.php': lines('<?php', 'namespace App\\Events;', 'class TrackPlayed {}'),
  'app/Events/TrackSkipped.php': lines('<?php', 'namespace App\\Events;', 'class TrackSkipped {}'),
  'app/Listeners/Scrobble.php': lines(
    '<?php',
    'namespace App\\Listeners;',
    'use App\\Events\\TrackPlayed;',
    'use App\\Events\\TrackSkipped;',
    'class Scrobble {',
    '    public function handle(TrackPlayed|TrackSkipped $event): void {}',
    '}',
  ),
  'app/Services/Player.php': lines(
    '<?php',
    'namespace App\\Services;',
    'use App\\Events\\TrackPlayed;',
    'use App\\Events\\TrackSkipped;',
    'class Player {',
    '    public function advance(): void {',
    '        event(new TrackSkipped());',
    '        event(new TrackPlayed());',
    '    }',
    '}',
  ),
}, ['e:TrackPlayed', 'e:TrackSkipped'], 'TrackSkipped');
