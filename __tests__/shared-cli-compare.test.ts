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
 * UNKNOWN, never a pass (C4). An empty result (`[]`, an empty list, a
 * not-found answer) is no answer (F10), and the not-found answers of `node` and
 * `explore` are the built CLI's own, on indexes made here; reads the fresh index
 * did not answer are UNKNOWN, never equal (F11); the comparison is on bytes and
 * includes the signal (F12).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';
import { CodeGraph } from '../src';

const directories: string[] = [];
afterAll(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function scratch(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cli-compare-'));
  directories.push(directory);
  return directory;
}

interface Output { out: string; err?: string; status?: number | null }
/** One side's reads, as `runReads` returns them. */
function side(root: string, outputs: Output[], reads: Array<{ args: string[] }> = READS) {
  return { root, rows: outputs.map((output, i) => ({ i, args: reads[i]!.args, status: output.status === undefined ? 0 : output.status,
    signal: null, ms: 1, stdout: Buffer.from(output.out), stderr: Buffer.from(output.err ?? '') })) };
}

const contextJson = (edges: Array<[string, string]>) => JSON.stringify({ query: 'q', nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  edges: edges.map(([source, target]) => ({ source, target, kind: 'calls' })) }, null, 2) + '\n';
const exploreText = (lines: string[]) => ['**Exploration: q**', '', '**Relationships**', '', '**calls:**', ...lines.map(l => `- ${l}`), ''].join('\n');
const CYCLES = JSON.stringify({ count: 1, cycles: [['src/a.ts', 'src/b.ts']] }, null, 2) + '\n';

/**
 * An answer to one codegraph-tree read, in the shape the CLI prints it
 * (src/bin/codegraph.ts): `query` and `files` a bare array, `callers`,
 * `callees`, `impact`, `affected` and `context` an object with its own list,
 * `node` and `explore` text. `tag` makes answers of different states differ.
 */
function treeAnswer(args: string[], root: string, tag: unknown): Output {
  const item = { name: args[1], filePath: `${root}/src/shared/init.ts`, tag };
  const json = (value: unknown) => ({ out: `${JSON.stringify(value, null, 2)}\n` });
  switch (args[0]) {
    case 'query': case 'files': return json([item]);
    case 'callers': return json({ symbol: args[1], callers: [item], total: 1 });
    case 'callees': return json({ symbol: args[1], callees: [item], total: 1 });
    case 'impact': return json({ symbol: args[1], nodeCount: 1, affected: [item] });
    case 'affected': return json({ changedFiles: [args[1]], affectedTests: [item], totalDependentsTraversed: 1 });
    case 'context': return json({ query: args[1], nodes: [item], edges: [] });
    case 'cycles': return { out: CYCLES, status: 1 };
    default: return { out: `**${args.slice(1).join(' ')}**\n${JSON.stringify(item)}\n` };
  }
}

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

const TREE = cliCompare.CODEGRAPH_TREE_READS as Array<{ args: string[] }>;
/** One side's answers to every codegraph-tree read (`cycles` exits 1: it lists a circular import); `change` plants outputs. */
function treeSide(root: string, change: (outputs: Output[]) => void = () => {}) {
  const outputs = TREE.map((spec, i) => treeAnswer(spec.args, root, i));
  change(outputs);
  return side(root, outputs, TREE);
}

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
    expect(comparison.state, 'F11: a read the fresh index fails leaves parity UNKNOWN').toBe('UNKNOWN');
    expect(differenceOf(comparison, 1)?.fields, 'the failing read differs in status, stdout and stderr').toEqual(['status', 'out', 'err']);
    expect(differenceOf(comparison, 1)?.label, 'C3: a failing read is a content difference').toBe('content');
    expect(cliCompare.readsUseful(comparison, READS), 'C2: one failing fresh read makes the reads prove nothing').toBe(false);
    const sharedFails = cliCompare.compareReads(side(SHARED_ROOT, planted), side(FRESH_ROOT, clean(FRESH_ROOT)), READS);
    expect(sharedFails.state, 'a read only the shared side fails must make the reads differ').toBe('differ');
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
    // `fail` answers by its own exit contract, exit 3, as `cycles` answers with exit 1.
    const reads = [cliCompare.readSpec(['query', 'x']), cliCompare.readSpec(['fail', 'y'], ({ status }: { status: number }) => status === 3)];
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
  const tree = TREE;
  const cycles = tree.findIndex(spec => spec.args[0] === 'cycles');
  /** Every codegraph-tree read answered; `cycles` exits 1 because it lists a circular import. */
  const answers = treeSide;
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

describe('F10: an empty result is not an answer', () => {
  const read = (command: string) => TREE.findIndex(spec => spec.args[0] === command);
  /** readsUseful when one read gives `output` on both sides, as a read of a symbol or file the tree lacks does. */
  const usefulWith = (index: number, output: Output) => {
    const plant = (outputs: Output[]) => { outputs[index] = output; };
    return cliCompare.readsUseful(cliCompare.compareReads(treeSide(SHARED_ROOT, plant), treeSide(FRESH_ROOT, plant), TREE), TREE);
  };

  test('F10: query answering [] is not useful', () => {
    const query = read('query');
    expect(query, 'the codegraph-tree reads keep a query --json').toBeGreaterThanOrEqual(0);
    expect(usefulWith(query, treeAnswer(TREE[query]!.args, '/x', 'found')), 'a query that finds its symbol answers').toBe(true);
    expect(usefulWith(query, { out: '[]\n' }), 'F10: query <absent symbol> --json prints [] and exits 0: no answer').toBe(false);
    const result = cliCompare.verdict(evidence(dir => {
      for (const state of ['shared-0', 'fresh-0', 'shared-a', 'fresh-a', 'shared-b', 'fresh-b', 'shared-r']) {
        fs.writeFileSync(path.join(dir, 'reads', state, `${query}.out`), '[]\n');
      }
    }));
    expect(result.checks.freshReadsUseful, 'F10: a query answering [] in every state proves nothing').toBe(false);
    expect(result.pass).toBe(false);
  });

  test('F10: a JSON read listing nothing, or printing no JSON, is not useful', () => {
    const cases: Array<[string, Output, string]> = [
      ['callers', { out: JSON.stringify({ symbol: 's', callers: [], total: 0 }) }, 'callers of a symbol nothing calls lists none'],
      ['callers', { out: 'ℹ Symbol "s" not found — did you mean: t?\n' }, 'callers of an absent symbol prints no JSON under --json'],
      ['callees', { out: 'ℹ Symbol "s" not found\n' }, 'callees of an absent symbol prints no JSON under --json'],
      ['impact', { out: JSON.stringify({ symbol: 's', nodeCount: 0, affected: [] }) }, 'impact that reaches nothing'],
      ['affected', { out: JSON.stringify({ changedFiles: ['gone.ts'], affectedTests: [], totalDependentsTraversed: 0 }) },
        'affected of a deleted file lists no test'],
      ['files', { out: 'ℹ No files found matching the criteria.\n' }, 'files that match nothing print no JSON'],
      ['files', { out: '[]\n' }, 'files listing none'],
      ['context', { out: JSON.stringify({ query: 'q', nodes: [], edges: [] }) }, 'context that finds no symbol'],
    ];
    for (const [command, output, why] of cases) {
      const index = read(command);
      expect(index, `the codegraph-tree reads keep a ${command} --json read`).toBeGreaterThanOrEqual(0);
      expect(usefulWith(index, treeAnswer(TREE[index]!.args, '/x', 'found')), `${command}: a listed answer answers`).toBe(true);
      expect(usefulWith(index, output), `F10: ${why}`).toBe(false);
    }
  });
});

/**
 * F10 (review Medium 1): the not-found answers of `node` and `explore` come from
 * the product, not from copies of the strings the comparator matches. The built
 * CLI runs each node and explore read of the codegraph-tree reads on three
 * indexes made here: one that defines every symbol and file those reads name,
 * one that defines none of them, and one with nothing indexed. A reworded or new
 * not-found answer on these paths then counts as an answer, and a test here fails.
 */
describe('F10: the product\'s own not-found answers are not answers', () => {
  const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const cliEnv = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' };
  /** The flow's reads that answer in text, not JSON. */
  const TEXT_READS = TREE.filter(spec => spec.args[0] === 'node' || spec.args[0] === 'explore');
  /** Every symbol and file the text reads name. */
  const PRESENT: Record<string, string> = {
    'src/shared/init.ts': [
      'export function verifyPublicationInputs(inputs: string[]): boolean { return stageBasePredecessor(inputs.length) > 0; }',
      'export function stageBasePredecessor(count: number): number { return count; }', ''].join('\n'),
    'src/shared/replay-dependency-patch.ts': [
      "import { verifyPublicationInputs } from './init';",
      'export function tryDependencyPatch(paths: string[]): boolean { return verifyPublicationInputs(paths); }', ''].join('\n'),
    'src/shared/receipt.ts': [
      '/** The dependency receipt coverage of the predecessor proof. */',
      'export function dependencyReceiptCoverage(): number { return predecessorProof(); }',
      'export function predecessorProof(): number { return 1; }', ''].join('\n'),
  };
  /** A tree with an indexed file of its own and none of the names above. */
  const ABSENT: Record<string, string> = { 'src/other.ts': 'export function unrelatedThing(): number { return 1; }\n' };
  /** A tree with no source file: the index is empty. */
  const EMPTY: Record<string, string> = { 'README.md': '# No source files\n' };
  const roots: Record<string, string> = {};
  const problems: string[] = [];

  beforeAll(async () => {
    for (const [tree, files] of Object.entries({ present: PRESENT, absent: ABSENT, empty: EMPTY })) {
      const root = fs.realpathSync(scratch());
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      }
      const graph = CodeGraph.initSync(root);
      try {
        const index = await graph.indexAll();
        const sources = Object.keys(files).filter(file => file.endsWith('.ts')).length;
        if (!index.success || index.filesIndexed !== sources || index.filesErrored !== 0) {
          problems.push(`fixture: the ${tree} tree indexed ${index.filesIndexed} of ${sources} files, ${index.filesErrored} errored`);
        }
      } finally { graph.close(); }
      roots[tree] = root;
    }
  }, 300_000);

  /** Each read run by the built CLI in a tree, and whether the comparator counts it as answered. */
  function answers(tree: string, reads: Array<{ args: string[] }>) {
    const run = cliCompare.runReads({ command: [process.execPath, BIN], cwd: roots[tree]!, env: cliEnv, reads });
    const comparison = cliCompare.compareReads(run, run, reads);
    const failing = new Set(comparison.failingFresh.map((row: { args: string[] }) => JSON.stringify(row.args)));
    return run.rows.map((row: { args: string[]; status: number | null; stdout: Buffer; stderr: Buffer }) => ({
      read: row.args.join(' '), status: row.status, out: row.stdout.toString('utf8'), err: row.stderr.toString('utf8'),
      answered: !failing.has(JSON.stringify(row.args)) }));
  }
  const shown = (row: { out: string; err: string }) => JSON.stringify((row.out.trim() || row.err.trim()).split('\n')[0]!.slice(0, 200));

  /** The CLI ran and printed, so a read that is not answered is so by the not-found check, not by a failed run. */
  function expectNotAnswered(rows: ReturnType<typeof answers>, why: string) {
    expect(rows.length, `the reads on ${why} ran`).toBeGreaterThan(0);
    for (const row of rows) {
      expect([row.status, row.out.trim().length > 0], `${row.read} on ${why}: the CLI exits 0 and prints (${shown(row)})`).toEqual([0, true]);
      expect(row.answered, `F10: ${row.read} on ${why} printed ${shown(row)}, which must not count as an answer`).toBe(false);
    }
  }

  test('F10 product: node and explore of names the tree has answer (control)', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const kinds = new Set(TEXT_READS.map(spec => (spec.args[0] === 'node' && spec.args.includes('--file') ? 'node --file' : spec.args[0])));
    expect([...kinds].sort(), 'the codegraph-tree reads keep node, node --file and explore').toEqual(['explore', 'node', 'node --file']);
    for (const row of answers('present', TEXT_READS)) {
      expect(row.answered, `${row.read} on a tree that defines what it names must answer; it printed ${shown(row)}`).toBe(true);
    }
  }, 120_000);

  test('F10 product: node and explore of names the tree lacks are not answers', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const [own] = answers('absent', [cliCompare.readSpec(['node', '--file', 'src/other.ts', '--symbols-only'])]);
    expect(own!.answered, `fixture: the tree has an indexed file of its own; it printed ${shown(own!)}`).toBe(true);
    expectNotAnswered(answers('absent', TEXT_READS), 'a tree without what it names');
  }, 120_000);

  test('F10 product: node and explore on an empty index are not answers', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    expectNotAnswered(answers('empty', TEXT_READS), 'an index with nothing in it');
  }, 120_000);

  test('F10 product: explore naming one identifier the index lacks is not an answer', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const names = ['verifyPublicationInputs', 'tryDependencyPatch'];
    const [found] = answers('present', [cliCompare.readSpec(['explore', ...names])]);
    expect(found!.answered, `control: explore of names the tree defines answers; it printed ${shown(found!)}`).toBe(true);
    const rows = answers('present', [cliCompare.readSpec(['explore', ...names, 'neverDefinedAnywhere'])]);
    expect(rows[0]?.out, 'the answer shows the source of the names the tree defines').toContain('export function verifyPublicationInputs');
    expectNotAnswered(rows, 'a tree that lacks one of its names');
  }, 120_000);
});

describe('F11: reads the fresh index did not answer are UNKNOWN', () => {
  test('F11: reads that all failed are UNKNOWN, not equal', () => {
    const failed = (root: string) => treeSide(root, outputs => outputs.fill({ out: '', err: 'CodeGraph not initialized\n', status: 1 }));
    const comparison = cliCompare.compareReads(failed(SHARED_ROOT), failed(FRESH_ROOT), TREE);
    expect(comparison.state, 'F11: reads failing alike on both sides are byte-equal but prove nothing').toBe('UNKNOWN');
    expect(cliCompare.describeDifferences(comparison)).toMatch(/^UNKNOWN: /);
    const one = (root: string) => treeSide(root, outputs => { outputs[0] = { out: '', status: 1 }; });
    expect(cliCompare.compareReads(one(SHARED_ROOT), one(FRESH_ROOT), TREE).state, 'F11: one read failing on both sides is UNKNOWN')
      .toBe('UNKNOWN');
    expect(cliCompare.compareReads(treeSide(SHARED_ROOT), treeSide(FRESH_ROOT), TREE).state, 'answered reads compare equal').toBe('equal');
    expect(cliCompare.compareReads(one(SHARED_ROOT), treeSide(FRESH_ROOT), TREE).state, 'a read only the shared side fails differs')
      .toBe('differ');
  });
});

describe('F12: bytes, signal and spawn error', () => {
  const reads = [cliCompare.readSpec(['node', 'a'])];
  const row = (stdout: Buffer, extra: Record<string, unknown> = {}) =>
    ({ i: 0, args: reads[0]!.args, status: 0, signal: null, ms: 1, stdout, stderr: Buffer.alloc(0), ...extra });

  test('F12: outputs that differ only in invalid UTF-8 bytes differ', () => {
    const shared = { root: SHARED_ROOT, rows: [row(Buffer.from([0x61, 0xff, 0x0a]))] };
    const fresh = { root: FRESH_ROOT, rows: [row(Buffer.from([0x61, 0xfe, 0x0a]))] };
    expect(shared.rows[0]!.stdout.toString('utf8'), 'fixture: both decode to the same text').toBe(fresh.rows[0]!.stdout.toString('utf8'));
    const comparison = cliCompare.compareReads(shared, fresh, reads);
    expect(comparison.state, 'F12: the comparison is byte for byte, not on decoded text').toBe('differ');
    expect(comparison.differences[0]?.fields).toEqual(['out']);
    expect(comparison.differences[0]?.label, 'F12: bytes that decode alike are a content difference').toBe('content');
    expect(comparison.differences[0]?.firstStdoutDifference, 'the first difference is a byte offset').toBe(1);
    // Each side's root is written as <ROOT> in the bytes, beside bytes that are not UTF-8.
    const rooted = (root: string) => ({ root, rows: [row(Buffer.concat([Buffer.from(`${root}/src/a.ts `), Buffer.from([0xff, 0x0a])]))] });
    expect(cliCompare.compareReads(rooted(SHARED_ROOT), rooted(FRESH_ROOT), reads).state, 'the root is replaced in the bytes').toBe('equal');
  });

  test('F12: a differing signal differs', () => {
    // A read whose contract takes any output, so only the signal tells the two sides apart.
    const anyOutput = [cliCompare.readSpec(['sleep', '9'], () => true)];
    const killed = (root: string, signal: string) => ({ root, rows: [{ i: 0, args: anyOutput[0]!.args, status: null, signal, ms: 1,
      stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }] });
    const comparison = cliCompare.compareReads(killed(SHARED_ROOT, 'SIGKILL'), killed(FRESH_ROOT, 'SIGTERM'), anyOutput);
    expect(comparison.state, 'F12: a read killed by another signal differs').toBe('differ');
    expect(comparison.differences[0]?.fields).toEqual(['signal']);
    expect(comparison.differences[0]?.label).toBe('content');
    expect(cliCompare.compareReads(killed(SHARED_ROOT, 'SIGTERM'), killed(FRESH_ROOT, 'SIGTERM'), anyOutput).state).toBe('equal');
  });

  test('F12: the evidence layout keeps the signal and the spawn error', () => {
    const directory = path.join(scratch(), 'reads');
    cliCompare.writeReads(directory, { root: SHARED_ROOT, rows: [row(Buffer.alloc(0),
      { status: null, signal: 'SIGTERM', error: 'spawnSync /x ETIMEDOUT' })] });
    const loaded = cliCompare.loadReads(directory).rows[0];
    expect([loaded.signal, loaded.error], 'F12: loadReads shows why a read did not answer').toEqual(['SIGTERM', 'spawnSync /x ETIMEDOUT']);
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
      stdout: Buffer.from(treeAnswer(spec.args, root, content).out), stderr: Buffer.alloc(0) })) });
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
    expect(String(result.checks.parityEditA), 'F11: the same failure on both sides is UNKNOWN, not parity').toMatch(/^UNKNOWN: /);
    expect(result.checks.freshReadsUseful, 'C2: a read failing on both sides proves nothing').toBe(false);
    expect(result.pass).toBe(false);
  });
});
