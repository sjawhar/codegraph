import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { GO_IMPLEMENTS_COHORTS, settleGoImplements } from '../src/resolution/go-implements-synthesis';
import { seekDerivedReadsByLookup, seekDerivedReadsByPartition } from '../src/shared/resolution-dependencies';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';

it('promotes a cap loser and finds a previously empty Go interface using only related cohorts', async () => {
  const root = fs.mkdtempSync(path.join(__dirname, '../node_modules/.shared-go-implements-'));
  const graphs: CodeGraph[] = [];
  try {
    for (const method of ['Read', 'Start']) {
      const checkout = path.join(root, method);
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'interfaces.go'), `package fixture

type Reader interface { Read() }
type Starter interface { Start() }
type Stopper interface { Stop() }
type Untouched struct{}
func (Untouched) Stop() {}
`);
      fs.writeFileSync(path.join(checkout, 'a-first.go'), `package fixture

type First struct{}
func (First) ${method}() {}
`);
      fs.writeFileSync(path.join(checkout, 'z-rest.go'), `package fixture\n\n${Array.from({ length: 40 }, (_, i) =>
        `type Candidate${i} struct{}\nfunc (Candidate${i}) Read() {}\n`).join('\n')}`);
      const graph = await CodeGraph.init(checkout);
      graphs.push(graph);
      const capture = method === 'Read';
      expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
        .toMatchObject({ success: true, filesErrored: 0 });
    }
    const [before, after] = graphs;
    if (!before || !after) throw new Error('Missing Go interface fixtures');
    const old = before['queries'];
    const live = after['queries'];
    const db = before['db'].getDb();
    const receipt = openSynthesisProposalReceipt(db, SYNTH_PASSES.map(pass => pass.name), 'main');
    if (!receipt) throw new Error('Missing Go synthesis proposal receipt');
    const find = (name: string) => {
      const node = live.getNodesByName(name)[0];
      if (!node) throw new Error(`Missing Go fixture node ${name}`);
      return node.id;
    };
    const reader = find('Reader');
    const starter = find('Starter');
    const stopper = find('Stopper');
    const first = find('First');
    const last = find('Candidate39');
    const oldEdges = (id: string) => old.getIncomingEdges(id, ['implements']);
    expect(oldEdges(reader)).toHaveLength(40);
    expect(oldEdges(reader).some(edge => edge.source === last)).toBe(false);
    expect(oldEdges(starter)).toEqual([]);
    expect(oldEdges(stopper).map(edge => edge.source)).toEqual([find('Untouched')]);
    const seenCohorts = new Set<string>();
    const scan = vi.spyOn(live, 'iterateNodesByKindIn').mockImplementation(() => {
      throw new Error('Scoped Go implements requested a whole kind inventory');
    });
    const result = await settleGoImplements({
      queries: live, context: after['resolver'].getResolutionContext(), prior: receipt,
      priorReads: {
        byLookup: (boundary, pass, kind, key) => seekDerivedReadsByLookup(db, 'main', boundary, pass, kind, key),
        byPartition(boundary, pass, partition) {
          if (boundary === GO_IMPLEMENTS_COHORTS) seenCohorts.add(partition);
          return seekDerivedReadsByPartition(db, 'main', boundary, pass, partition);
        },
      },
      changedFiles: ['a-first.go'],
      changedNodes: [...old.getNodesByFile('a-first.go'), ...live.getNodesByFile('a-first.go')],
      changedLookups: [], competingPairs: [], activePasses: new Set(['goImplements']), onYield: () => undefined,
    });
    expect(scan).not.toHaveBeenCalled();
    expect(seenCohorts).toEqual(new Set([reader, starter]));
    expect(result.proposalReplacements.map(update => update.partition).sort()).toEqual([reader, starter].sort());
    const changes = result.pairs.filter(pair => !!pair.before !== !!pair.after)
      .map(pair => [pair.source, pair.target, !!pair.after]);
    expect(changes).toEqual(expect.arrayContaining([
      [first, reader, false], [last, reader, true], [first, starter, true],
    ]));
    expect(changes).toHaveLength(3);
    for (const { partition, proposals } of result.proposalReplacements) {
      expect(proposals.map(proposal => proposal.edge)).toEqual(expect.arrayContaining(live.getIncomingEdges(partition, ['implements'])));
      expect(proposals).toHaveLength(live.getIncomingEdges(partition, ['implements']).length);
    }
  } finally {
    for (const graph of graphs) graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
