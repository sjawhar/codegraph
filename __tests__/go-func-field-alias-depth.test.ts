/**
 * The Go func-field pass follows `type A = B` and `type A B` to the struct a
 * name means, a bounded number of aliases deep, and keeps each answer in a
 * memo (`resolveType`). The full pass (`goFuncFieldEdges`) shares one
 * evaluator, and so one memo, across every file in order; scoped synthesis
 * makes a fresh evaluator for each file. A memo key that leaves out how deep
 * a lookup is hands one site's answer to another site in the same file: a
 * chain of aliases that runs out of depth caches `Handler` as unknown for a
 * later plain `h Handler`, or a plain `Handler` read first gives the chain a
 * struct it does not reach on its own. Which sites link then depends on which
 * site is read first.
 *
 * Every expected value here is computed: the other call order, a fresh
 * evaluator per file, or the index of the same project with its two sites in
 * the other text order. No list of which sites link is written by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { Node } from '../src/types';
import type { QueryBuilder } from '../src/db/queries';
import type { ResolutionContext } from '../src/resolution/types';
import { GoFuncFieldInputs } from '../src/resolution/go-func-field-inputs';
import {
  createGoFuncFieldEvaluator,
  goFuncFieldOwner,
  type GoFuncFieldEvaluator,
} from '../src/resolution/go-func-field-synthesizer';

/**
 * The chain of aliases, in order: each names the next, and the last names `Handler`.
 * It must stay longer than the resolver's alias depth; the guard in the evaluator test checks that.
 */
const CHAIN = ['A', 'B', 'C', 'D'];
const TYPES = 'chain/types.go';
const USE = 'chain/use.go';
const GO_MOD = 'module example.com/app\n\ngo 1.22\n';

const HEAD = `package chain

type Handler struct {
	Run func()
}

${CHAIN.map((name, i) => `type ${name} = ${CHAIN[i + 1] ?? 'Handler'}`).join('\n')}

func work() {}

func wire() Handler {
	return Handler{Run: work}
}
`;
/** A plain site, in the file that declares the chain's last alias. */
const DIRECT = `
func direct(h Handler) {
	h.Run()
}
`;
/** A site whose type is the head of the chain. */
const VIA_ALIAS = `
func viaAlias(a ${CHAIN[0]}) {
	a.Run()
}
`;

/** Arm 1: the plain site in the chain's file, the alias site in another file of the package. */
const TWO_FILES: Record<string, string> = { 'go.mod': GO_MOD, [TYPES]: HEAD + DIRECT, [USE]: `package chain\n${VIA_ALIAS}` };
/** Arm 2: one file, the alias site above the plain site, and the same file the other way round. */
const ALIAS_ABOVE: Record<string, string> = { 'go.mod': GO_MOD, [TYPES]: HEAD + VIA_ALIAS + DIRECT };
const ALIAS_BELOW: Record<string, string> = { 'go.mod': GO_MOD, [TYPES]: HEAD + DIRECT + VIA_ALIAS };

const roots: string[] = [];
const graphs: CodeGraph[] = [];
let prevOffloadDisable: string | undefined;
let twoFiles: CodeGraph;
let aliasAbove: CodeGraph;
let aliasBelow: CodeGraph;

async function indexProject(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-alias-depth-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const cg = await CodeGraph.init(root, { index: true });
  graphs.push(cg);
  return cg;
}

beforeAll(async () => {
  prevOffloadDisable = process.env.CODEGRAPH_OFFLOAD_DISABLE;
  process.env.CODEGRAPH_OFFLOAD_DISABLE = '1';
  twoFiles = await indexProject(TWO_FILES);
  aliasAbove = await indexProject(ALIAS_ABOVE);
  aliasBelow = await indexProject(ALIAS_BELOW);
}, 180_000);

afterAll(() => {
  for (const cg of graphs) cg.destroy();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  if (prevOffloadDisable === undefined) delete process.env.CODEGRAPH_OFFLOAD_DISABLE;
  else process.env.CODEGRAPH_OFFLOAD_DISABLE = prevOffloadDisable;
});

interface PassSetup {
  cg: CodeGraph;
  inputs: GoFuncFieldInputs;
  files: string[];
  declarations: Map<string, Node[]>;
  owners: Set<string>;
}

/** The inputs, files, declarations and struct owners `goFuncFieldEdges` builds before it walks the files. */
function passSetup(cg: CodeGraph): PassSetup {
  // The pass reads the index's query builder and the resolver's context, both private to CodeGraph.
  const internals = cg as unknown as { queries: QueryBuilder; resolver: { context: ResolutionContext } };
  const queries = internals.queries;
  const ctx = internals.resolver.context;
  const inventory = new GoFuncFieldInputs(queries, ctx);
  const files = inventory.files();
  const fileSet = new Set(files);
  const generated = inventory.generated(files);
  const inputs = new GoFuncFieldInputs(queries, ctx, undefined, {
    fileState: (file) => ({ indexed: fileSet.has(file), generated: generated(file) }),
  });
  const declarations = new Map<string, Node[]>();
  const owners = new Set<string>();
  for (const kind of ['struct', 'type_alias'] as const) {
    for (const node of inputs.declarations(kind)) {
      if (generated(node.filePath)) continue;
      declarations.set(node.filePath, [...(declarations.get(node.filePath) ?? []), node]);
      if (kind === 'struct') owners.add(goFuncFieldOwner(node));
    }
  }
  return { cg, inputs, files, declarations, owners };
}

/** The calls through func fields that one evaluator finds in `files`, read in that order, as `<function> <field>`. */
function dispatches(setup: PassSetup, evaluator: GoFuncFieldEvaluator, files: readonly string[]): string[] {
  const fields = new Set<string>();
  // The pass's `literals` step is left out: struct literals give direct and copy facts, not dispatch facts.
  for (const owner of setup.owners) for (const field of evaluator.fieldNames(owner)) fields.add(field);
  const found: string[] = [];
  for (const file of files) {
    const { gate } = evaluator.discover(file, setup.declarations.get(file) ?? []);
    for (const fact of evaluator.selectors(file, gate, (field) => fields.has(field))) {
      if (fact.kind === 'dispatch') found.push(`${setup.cg.getNode(fact.source)?.name} ${fact.field}`);
    }
  }
  return found.sort();
}

/** The go-func-field `calls` edges of an index, as `<source> -> <target>`. */
function funcFieldEdges(cg: CodeGraph, files: Record<string, string>): string[] {
  const ids = Object.keys(files)
    .filter((file) => file.endsWith('.go'))
    .flatMap((file) => cg.getNodesInFile(file))
    .map((n) => n.id);
  return cg
    .getOutgoingEdgesFrom(ids, ['calls'])
    .filter((e) => e.metadata?.synthesizedBy === 'go-func-field')
    .map((e) => `${cg.getNode(e.source)?.name} -> ${cg.getNode(e.target)?.name}`)
    .sort();
}

describe('a Go alias chain gives the same func-field result in any read order', () => {
  it('indexes every name of the chain as a Go type alias, ending at a struct', () => {
    for (const cg of [twoFiles, aliasAbove, aliasBelow]) {
      const kinds = (name: string): string[] =>
        cg.getNodesByName(name).filter((n) => n.filePath === TYPES).map((n) => n.kind);
      expect(Object.fromEntries(CHAIN.map((name) => [name, kinds(name)])))
        .toEqual(Object.fromEntries(CHAIN.map((name) => [name, ['type_alias']])));
      expect(kinds('Handler')).toEqual(['struct']);
    }
  });

  it('finds the same calls with one evaluator in either file order as with a fresh evaluator per file', () => {
    const setup = passSetup(twoFiles);
    expect(new Set(setup.files)).toEqual(new Set(Object.keys(TWO_FILES).filter((file) => file.endsWith('.go'))));
    const forward = [...setup.files];
    const backward = [...setup.files].reverse();
    const shared = (order: readonly string[]) => dispatches(setup, createGoFuncFieldEvaluator(setup.inputs), order);
    // What scoped synthesis computes: no memo outlives one file.
    const perFile = Object.fromEntries(
      setup.files.map((file) => [file, dispatches(setup, createGoFuncFieldEvaluator(setup.inputs), [file])]),
    );
    const fresh = Object.values(perFile).flat().sort();
    expect({
      [`one evaluator, ${forward[0]} first`]: shared(forward),
      [`one evaluator, ${backward[0]} first`]: shared(backward),
    }).toEqual({
      [`one evaluator, ${forward[0]} first`]: fresh,
      [`one evaluator, ${backward[0]} first`]: fresh,
    });
    expect(fresh.length).toBeGreaterThan(0);
    // The assertions above can fail only while the two sites, each read alone, resolve differently.
    expect(
      new Set(Object.values(perFile).map((found) => found.length > 0)).size,
      `Each site read alone with a fresh evaluator links its call: ${JSON.stringify(perFile)}. ` +
        `The chain no longer runs past the resolver's alias depth, so no memo key can change which sites link. ` +
        `Lengthen CHAIN until the alias site alone links nothing, or drop this test if the resolver no longer bounds alias depth.`,
    ).toBe(2);
  });

  it('links the same calls in the index whichever site the file holds first', () => {
    const above = funcFieldEdges(aliasAbove, ALIAS_ABOVE);
    const below = funcFieldEdges(aliasBelow, ALIAS_BELOW);
    expect({ 'alias site below the plain site': below }).toEqual({ 'alias site below the plain site': above });
    expect(above.length).toBeGreaterThan(0);
  });
});
