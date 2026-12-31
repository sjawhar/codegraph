/**
 * Unit tests of the CLI comparator `scripts/shared-graph/cli-compare.mjs`
 * (INFRA-6812, R9 repair plan 1.2 items 3 and 7; tester T6, C2-C4).
 *
 * Each planted fault of the tester's comparator controls is a test here: the
 * comparator must report the fault when it is planted and report equality on
 * the same reads without it. The byte comparison is the gate; the multiset
 * label (`order-only` or `content`) says what kind of difference it is (C3).
 * A read counts as answered only by its own exit contract (C2: `cycles`
 * exits 1 when it lists circular imports). The per-invocation sync record is
 * cross-checked against the preload observer, and a missing record is
 * UNKNOWN, never a pass (C4).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';

const directories: string[] = [];
afterAll(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function scratch(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cli-compare-'));
  directories.push(directory);
  return directory;
}

interface Output { out: string; err?: string; status?: number }
/** One side's reads, as `runReads` returns them. */
function side(root: string, outputs: Output[]) {
  return { root, rows: outputs.map((output, i) => ({ i, args: READS[i]!.args, status: output.status ?? 0, signal: null, ms: 1,
    stdout: Buffer.from(output.out), stderr: Buffer.from(output.err ?? '') })) };
}

const contextJson = (edges: Array<[string, string]>) => JSON.stringify({ query: 'q', nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  edges: edges.map(([source, target]) => ({ source, target, kind: 'calls' })) }, null, 2) + '\n';
const exploreText = (lines: string[]) => ['**Exploration: q**', '', '**Relationships**', '', '**calls:**', ...lines.map(l => `- ${l}`), ''].join('\n');
const CYCLES = JSON.stringify({ count: 1, cycles: [['src/a.ts', 'src/b.ts']] }, null, 2) + '\n';

const READS = [
  ['context', 'q', '--format', 'json', '--no-code'],
  ['explore', 'a', 'b'],
  ['node', 'a'],
].map(args => cliCompare.readSpec(args));

/** The clean reads: identical answers in two different roots. */
function clean(root: string): Output[] {
  return [
    { out: contextJson([['a', 'b'], ['b', 'c'], ['c', 'a']]) },
    { out: exploreText(['a → b', 'b → c', 'c → a']) },
    { out: `a (function) ${root}/src/a.ts:1\n` },
  ];
}

const SHARED_ROOT = '/work/run/checkout';
const FRESH_ROOT = '/work/run/fresh';

function differenceOf(comparison: { state: string; differences: Array<{ args: string[]; fields: string[]; label?: string }> }, read: number) {
  return comparison.differences.find(d => d.args === READS[read]!.args);
}

describe('planted faults in the reads', () => {
  test('planted byte difference', () => {
    const fresh = side(FRESH_ROOT, clean(FRESH_ROOT));
    expect(cliCompare.compareReads(side(SHARED_ROOT, clean(SHARED_ROOT)), fresh, READS).state, 'clean reads compare equal').toBe('equal');
    const planted = clean(SHARED_ROOT);
    planted[0] = { out: planted[0]!.out.replace('"query": "q"', '"query": "Q"') };
    const comparison = cliCompare.compareReads(side(SHARED_ROOT, planted), fresh, READS);
    expect(comparison.state, 'one changed byte must make the reads differ').toBe('differ');
    expect(comparison.differences.map((d: { args: string[]; fields: string[] }) => [d.args[0], d.fields]), 'the byte difference names its read and field')
      .toEqual([['context', ['out']]]);
  });

  test('planted order-only difference', () => {
    const fresh = side(FRESH_ROOT, clean(FRESH_ROOT));
    const planted = clean(SHARED_ROOT);
    planted[0] = { out: contextJson([['b', 'c'], ['a', 'b'], ['c', 'a']]) };
    const comparison = cliCompare.compareReads(side(SHARED_ROOT, planted), fresh, READS);
    expect(comparison.state, 'edges in another order must make the reads differ: the byte comparison is the gate').toBe('differ');
    expect(differenceOf(comparison, 0)?.label, 'C3: the same edges in another order are labelled order-only').toBe('order-only');
  });

  test('planted content difference', () => {
    const fresh = side(FRESH_ROOT, clean(FRESH_ROOT));
    const planted = clean(SHARED_ROOT);
    planted[0] = { out: contextJson([['a', 'b'], ['b', 'c'], ['c', 'b']]) };
    const comparison = cliCompare.compareReads(side(SHARED_ROOT, planted), fresh, READS);
    expect(comparison.state, 'a different edge must make the reads differ').toBe('differ');
    expect(differenceOf(comparison, 0)?.label, 'C3: a different edge is labelled content').toBe('content');
  });

  test('planted failing read on one side', () => {
    const shared = side(SHARED_ROOT, clean(SHARED_ROOT));
    const clean0 = cliCompare.compareReads(shared, side(FRESH_ROOT, clean(FRESH_ROOT)), READS);
    expect(cliCompare.readsUseful(clean0, READS), 'clean reads are useful').toBe(true);
    const planted = clean(FRESH_ROOT);
    planted[1] = { out: '', err: 'explore failed: database is locked\n', status: 1 };
    const comparison = cliCompare.compareReads(shared, side(FRESH_ROOT, planted), READS);
    expect(comparison.state, 'a read that fails on one side must make the reads differ').toBe('differ');
    expect(differenceOf(comparison, 1)?.fields, 'the failing read differs in status, stdout and stderr').toEqual(['status', 'out', 'err']);
    expect(differenceOf(comparison, 1)?.label, 'C3: a failing read is a content difference').toBe('content');
    expect(cliCompare.readsUseful(comparison, READS), 'C2: one failing fresh read makes the reads prove nothing').toBe(false);
  });

  test('planted unnormalized root path', () => {
    const fresh = side(FRESH_ROOT, clean(FRESH_ROOT));
    expect(cliCompare.compareReads(side(SHARED_ROOT, clean(SHARED_ROOT)), fresh, READS).state,
      'each side printing its own root compares equal once the root is written as <ROOT>').toBe('equal');
    const planted = clean(SHARED_ROOT);
    planted[2] = { out: `a (function) /work/run/store/repo/src/a.ts:1\n` };
    const comparison = cliCompare.compareReads(side(SHARED_ROOT, planted), fresh, READS);
    expect(comparison.state, 'a path outside the root must not be normalized away').toBe('differ');
    expect(differenceOf(comparison, 2)?.fields).toEqual(['out']);
  });

  test('runs a CLI and normalizes its root', () => {
    const directory = scratch();
    const cli = path.join(directory, 'fake-cli.cjs');
    fs.writeFileSync(cli, [
      "const args = process.argv.slice(2);",
      "process.stdout.write(JSON.stringify({ cwd: process.cwd(), args, color: process.env.NO_COLOR ?? null }) + '\\n');",
      "if (args[0] === 'fail') { process.stderr.write(`failed in ${process.cwd()}\\n`); process.exit(3); }",
    ].join('\n'));
    const roots = ['one', 'two'].map(name => {
      fs.mkdirSync(path.join(directory, name));
      return path.join(directory, name);
    });
    const reads = [['query', 'x'], ['fail', 'y']].map(args => cliCompare.readSpec(args));
    const [one, two] = roots.map(cwd => cliCompare.runReads({ command: [process.execPath, cli], cwd: fs.realpathSync(cwd), reads }));
    expect(one.rows.map((row: { status: number }) => row.status)).toEqual([0, 3]);
    expect(one.rows[1].stderr.toString()).toContain('failed in');
    expect(JSON.parse(one.rows[0].stdout.toString()).color, 'reads run with NO_COLOR').toBe('1');
    const comparison = cliCompare.compareReads(one, two, reads);
    expect(comparison.state, cliCompare.describeDifferences(comparison)).toBe('equal');
    expect(cliCompare.compareReads(one, { ...two, root: '/elsewhere' }, reads).state, 'the wrong root leaves the paths unequal').toBe('differ');
    // The evidence layout round-trips.
    const out = path.join(directory, 'reads-one');
    cliCompare.writeReads(out, one);
    expect(cliCompare.compareReads(cliCompare.loadReads(out), two, reads).state).toBe('equal');
  });
});

describe('C2: a read is answered by its own exit contract', () => {
  const tree = cliCompare.CODEGRAPH_TREE_READS as Array<{ args: string[] }>;
  const cycles = tree.findIndex(spec => spec.args[0] === 'cycles');
  /** Every codegraph-tree read answered; `cycles` exits 1 because it lists a circular import. */
  const answers = (root: string, change: (outputs: Output[]) => void = () => {}) => {
    const outputs: Output[] = tree.map((spec, i) => ({ out: `${JSON.stringify({ read: spec.args, root, i })}\n` }));
    outputs[cycles] = { out: CYCLES, status: 1 };
    change(outputs);
    return { root, rows: outputs.map((output, i) => ({ i, args: tree[i]!.args, status: output.status ?? 0, signal: null, ms: 1,
      stdout: Buffer.from(output.out), stderr: Buffer.from(output.err ?? '') })) };
  };
  const useful = (fresh: ReturnType<typeof answers>) =>
    cliCompare.readsUseful(cliCompare.compareReads(answers(SHARED_ROOT), fresh, tree), tree);

  test('C2: cycles exit 1 with cycles answers', () => {
    expect(cycles, 'the codegraph-tree reads keep cycles --json').toBeGreaterThanOrEqual(0);
    expect(useful(answers(FRESH_ROOT)), 'cycles --json exiting 1 with a listed cycle is an answer').toBe(true);
    expect(useful(answers(FRESH_ROOT, o => { o[cycles] = { out: '', status: 1 }; })),
      'C2: cycles exiting 1 with no JSON is a failing read').toBe(false);
    expect(useful(answers(FRESH_ROOT, o => { o[cycles] = { out: JSON.stringify({ count: 0, cycles: [] }), status: 1 }; })),
      'C2: cycles exiting 1 with no cycle listed is a failing read').toBe(false);
    expect(useful(answers(FRESH_ROOT, o => { o[cycles] = { out: CYCLES, status: 0 }; })),
      'C2: cycles exiting 0 while it lists a cycle breaks its contract').toBe(false);
    expect(useful(answers(FRESH_ROOT, o => { o[cycles] = { out: JSON.stringify({ count: 0, cycles: [] }), status: 0 }; })),
      'cycles exiting 0 with no cycle is an answer').toBe(true);
  });

  test('C2: one failing fresh read is not useful', () => {
    expect(useful(answers(FRESH_ROOT, o => { o[0] = { out: '', err: 'no index\n', status: 1 }; })),
      'C2: freshReadsUseful requires 0 failing reads').toBe(false);
    expect(useful(answers(FRESH_ROOT, o => { o[3] = { out: '' }; })), 'C2: an empty answer is a failing read').toBe(false);
  });
});

describe('C3: the multiset label', () => {
  test('C3: line order-only and content labels', () => {
    const fresh = side(FRESH_ROOT, clean(FRESH_ROOT));
    const swapped = clean(SHARED_ROOT);
    swapped[1] = { out: exploreText(['b → c', 'a → b', 'c → a']) };
    expect(differenceOf(cliCompare.compareReads(side(SHARED_ROOT, swapped), fresh, READS), 1)?.label,
      'C3: the same lines in another order are order-only').toBe('order-only');
    const cut = clean(SHARED_ROOT);
    cut[1] = { out: exploreText(['a → b', 'b → c', '... and 1 more']) };
    expect(differenceOf(cliCompare.compareReads(side(SHARED_ROOT, cut), fresh, READS), 1)?.label,
      'C3: a different line is content').toBe('content');
    const keys = clean(SHARED_ROOT);
    keys[0] = { out: JSON.stringify({ edges: JSON.parse(clean(SHARED_ROOT)[0]!.out).edges, nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], query: 'q' }, null, 2) + '\n' };
    expect(differenceOf(cliCompare.compareReads(side(SHARED_ROOT, keys), fresh, READS), 0)?.label,
      'C3: the same JSON members in another order are order-only').toBe('order-only');
  });
});

/** The preload observer's rows for one sync (`observe.cjs` in the managed flow). */
type TraceRow = Record<string, unknown>;
const keyedTrace = (attempts = 5): TraceRow[] => [
  { event: 'replayOverlay', dependencyExecution: { route: 'keyed', exactAttempts: attempts }, discovery: ['src/a.ts'] },
  { event: 'exit', code: 0, mainThread: true, resolveOne: attempts, maxRssKb: 1000, heapLimitBytes: 1 },
];
const unchangedTrace = (): TraceRow[] => [{ event: 'exit', code: 0, mainThread: true, resolveOne: 0, maxRssKb: 900, heapLimitBytes: 1 }];
const record = (route: string, overrides: Record<string, unknown> = {}) => ({ version: 1, invocation: 'x', pid: 1, route,
  reason: null, counters: { replayRuns: route === 'unchanged' ? 0 : 1, exactAttempts: 5, resolveOneCalls: 5, exactReplays: 0,
    wholeGraphSynthesisCalls: 0, wholeProjectPythonFingerprints: 0, wholeScansDuringResolve: {} }, visited: 1, population: 10,
  complete: true, ...overrides });
function trace(rows: TraceRow[]) {
  const directory = scratch();
  fs.writeFileSync(path.join(directory, 'sync-trace.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(directory, 'sync-status.json'), JSON.stringify({ mode: 'shared', state: 'ready' }));
  return cliCompare.loadTrace(directory, 'sync');
}

describe('C4: the sync record against the preload observer', () => {
  test('C4: record agrees with the observer', () => {
    expect(typeof cliCompare.crossCheckRecord, 'C4: the comparator has no record cross-check').toBe('function');
    expect(cliCompare.crossCheckRecord(record('keyed'), trace(keyedTrace())).state).toBe('agree');
    expect(cliCompare.crossCheckRecord(record('unchanged'), trace(unchangedTrace())).state).toBe('agree');
    const fallback = trace([{ event: 'replayOverlay', dependencyExecution: { route: 'fallback', reason: 'unproved-synthesis-passes: a, b' } },
      { event: 'wholeGraphSynthesis' }, { event: 'exit', code: 0, mainThread: true, resolveOne: 9 }]);
    expect(cliCompare.crossCheckRecord(record('edit-shape-fallback', { reason: 'unproved-synthesis-passes',
      counters: { ...record('keyed').counters, wholeGraphSynthesisCalls: 1 } }), fallback).state).toBe('agree');
  });

  test('C4: route, reason or synthesis disagree', () => {
    expect(typeof cliCompare.crossCheckRecord, 'C4: the comparator has no record cross-check').toBe('function');
    const disagreements = (r: unknown, rows: TraceRow[]) => {
      const result = cliCompare.crossCheckRecord(r, trace(rows));
      return [result.state, result.disagreements];
    };
    expect(disagreements(record('unchanged'), keyedTrace()), 'route').toEqual(['disagree', ['route']]);
    expect(disagreements(record('keyed', { reason: 'stale-receipt' }), keyedTrace()), 'reason').toEqual(['disagree', ['reason']]);
    expect(disagreements(record('keyed'), [...keyedTrace(), { event: 'wholeGraphSynthesis' }]), 'whole-graph synthesis')
      .toEqual(['disagree', ['wholeGraphSynthesisCalls']]);
    const rebuilt = [{ event: 'replayOverlay', dependencyExecution: null, sparsePublicationFallback: 'missing-replay-input-witnesses' },
      { event: 'exit', code: 0, mainThread: true, resolveOne: 9 }];
    expect(disagreements(record('rebuild:missing-replay-input-witnesses', { reason: 'missing-replay-input-witnesses' }), rebuilt),
      'a rebuild the observer saw forced agrees').toEqual(['agree', []]);
    expect(disagreements(record('rebuild:engine-format', { reason: 'engine-format' }), rebuilt), 'rebuild reason')
      .toEqual(['disagree', ['reason']]);
  });

  test('C4: a missing record is UNKNOWN', () => {
    expect(typeof cliCompare.crossCheckRecord, 'C4: the comparator has no record cross-check').toBe('function');
    expect(cliCompare.crossCheckRecord(undefined, trace(keyedTrace())).state, 'no record file').toBe('UNKNOWN');
    expect(cliCompare.crossCheckRecord({ ...record('keyed'), complete: undefined }, trace(keyedTrace())).state, 'a partial record')
      .toBe('UNKNOWN');
    expect(cliCompare.crossCheckRecord(record('keyed', { counters: {} }), trace(keyedTrace())).state, 'no synthesis counter')
      .toBe('UNKNOWN');
  });
});

/** A whole managed-flow evidence directory: three trees, every sync keyed or unchanged, records that agree. */
function evidence(plant: (dir: string) => void = () => {}): string {
  const dir = scratch();
  const tree = cliCompare.CODEGRAPH_TREE_READS as Array<{ args: string[] }>;
  const cycles = tree.findIndex(spec => spec.args[0] === 'cycles');
  const writeState = (name: string, root: string, content: string) => cliCompare.writeReads(path.join(dir, 'reads', name), {
    root, rows: tree.map((spec, i) => ({ i, args: spec.args, status: i === cycles ? 1 : 0, signal: null, ms: 2,
      stdout: Buffer.from(i === cycles ? CYCLES : `${JSON.stringify({ read: spec.args, content, at: `${root}/src` })}\n`),
      stderr: Buffer.alloc(0) })) });
  for (const [state, content] of [['0', 'base'], ['a', 'edit A'], ['b', 'edit B']]) {
    writeState(`shared-${state}`, '/w/checkout', content!);
    writeState(`fresh-${state}`, `/w/fresh-${state}`, content!);
    fs.writeFileSync(path.join(dir, `digest-shared-${state}.txt`), `digest ${content}\n`);
    fs.writeFileSync(path.join(dir, `digest-fresh-${state}.txt`), `digest ${content}\n`);
    fs.writeFileSync(path.join(dir, `fresh-${state}-status.json`), JSON.stringify({ mode: 'standalone', state: 'ready' }));
  }
  writeState('shared-r', '/w/checkout', 'base');
  fs.writeFileSync(path.join(dir, 'digest-shared-r.txt'), 'digest base\n');
  for (const label of cliCompare.OBSERVED_SYNCS as string[]) {
    const edit = ['sync-a', 'sync-b', 'sync-r'].includes(label);
    fs.writeFileSync(path.join(dir, `${label}-trace.jsonl`), (edit ? keyedTrace() : unchangedTrace()).map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, `${label}-status.json`), JSON.stringify({ mode: 'shared', state: 'ready', generation: 'g1',
      pendingChanges: { added: 0, modified: 0, removed: 0 } }));
    if (label.startsWith('sync-')) fs.writeFileSync(path.join(dir, `${label}-record.json`), JSON.stringify(record(edit ? 'keyed' : 'unchanged')));
  }
  plant(dir);
  return dir;
}
const edit = (file: string, change: (value: any) => any) => (dir: string) => {
  const target = path.join(dir, file);
  const text = fs.readFileSync(target, 'utf8');
  fs.writeFileSync(target, file.endsWith('.jsonl')
    ? change(text.split('\n').filter(Boolean).map(line => JSON.parse(line))).map((r: unknown) => JSON.stringify(r)).join('\n') + '\n'
    : JSON.stringify(change(JSON.parse(text))));
};

describe('the managed-flow verdict', () => {
  test('verdict passes clean evidence', () => {
    const result = cliCompare.verdict(evidence());
    const failing = Object.entries(result.checks).filter(([, value]) => value !== true);
    expect(failing, 'every check of clean evidence passes').toEqual([]);
    expect(result.checks.recordMatchesObserver, 'C4: the verdict cross-checks each sync record').toBe(true);
    expect(result.pass).toBe(true);
  });

  const faults: Array<[string, string, (dir: string) => void]> = [
    ['parity', 'parityEditA', dir => fs.writeFileSync(path.join(dir, 'reads', 'shared-a', '0.out'), 'changed\n')],
    ['digest', 'sameTreeEditB', dir => fs.writeFileSync(path.join(dir, 'digest-fresh-b.txt'), 'digest other\n')],
    ['route', 'syncAKeyed', edit('sync-a-trace.jsonl', rows => rows.map((r: any) => r.event === 'replayOverlay'
      ? { ...r, dependencyExecution: { route: 'fallback', reason: 'unproved-synthesis-passes' } } : r))],
    ['replay', 'unchangedAfterB', edit('sync-b-unchanged-trace.jsonl', rows => [...keyedTrace()])],
    ['pending', 'noPendingChanges', edit('sync-r-status.json', s => ({ ...s, pendingChanges: { added: 0, modified: 1, removed: 0 } }))],
    ['generation', 'oneGeneration', edit('sync-b-status.json', s => ({ ...s, generation: 'g2' }))],
    ['record route', 'recordMatchesObserver', edit('sync-a-record.json', r => ({ ...r, route: 'unchanged' }))],
  ];
  test.each(faults)('planted %s fault', (_name, check, plant) => {
    const result = cliCompare.verdict(evidence(plant));
    expect(result.checks[check], `${check} must fail`).toBe(false);
    expect(result.pass).toBe(false);
  });

  test('a missing record is UNKNOWN', () => {
    const result = cliCompare.verdict(evidence(dir => fs.rmSync(path.join(dir, 'sync-b-record.json'))));
    expect(String(result.checks.recordMatchesObserver), 'C4: a sync with no record is UNKNOWN').toMatch(/^UNKNOWN: .*sync-b/);
    expect(result.pass, 'C4: UNKNOWN never passes').toBe(false);
  });

  test('a read failing on both sides proves nothing', () => {
    const result = cliCompare.verdict(evidence(dir => {
      const failing = path.join(dir, 'reads', 'fresh-a');
      const index = JSON.parse(fs.readFileSync(path.join(failing, 'index.json'), 'utf8'));
      index.index[0].status = 1;
      fs.writeFileSync(path.join(failing, 'index.json'), JSON.stringify(index));
      const shared = path.join(dir, 'reads', 'shared-a');
      const sharedIndex = JSON.parse(fs.readFileSync(path.join(shared, 'index.json'), 'utf8'));
      sharedIndex.index[0].status = 1;
      fs.writeFileSync(path.join(shared, 'index.json'), JSON.stringify(sharedIndex));
    }));
    expect(result.checks.parityEditA, 'the same failure on both sides compares equal').toBe(true);
    expect(result.checks.freshReadsUseful, 'C2: a read failing on both sides proves nothing').toBe(false);
  });
});
