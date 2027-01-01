import * as path from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';
import {
  IncompatibleOrDamaged, RetryOrRefuse, requireIntact, requireStable,
} from '../src/shared/replay-refusals';

// Ruling 136 §5: a shared sync may leave the keyed route only to rebuild or
// rebase (an incompatible or damaged base or overlay) or to retry or refuse
// without publishing (a concurrent change, a lock failure, an unreadable
// required input). Each class carries one reason from its own closed list.

function thrown(run: () => void): unknown {
  try { run(); } catch (error) { return error; }
  return undefined;
}

test('requireIntact and requireStable pass a held condition', () => {
  expect(thrown(() => requireIntact('sealed', 'damaged-prior-dependency-receipt'))).toBeUndefined();
  expect(thrown(() => requireStable(1, 'overlay-lock-unavailable'))).toBeUndefined();
});

test('requireIntact raises IncompatibleOrDamaged with the reason it was given', () => {
  const error = thrown(() => requireIntact(false, 'damaged-prior-dependency-guard'));
  expect(error).toBeInstanceOf(IncompatibleOrDamaged);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(RetryOrRefuse);
  const damage = error as IncompatibleOrDamaged;
  expect(damage.reason).toBe('damaged-prior-dependency-guard');
  expect(damage.message).toBe('damaged-prior-dependency-guard');
  expect(damage.name).toBe('IncompatibleOrDamaged');
});

test('requireStable raises RetryOrRefuse with the reason it was given', () => {
  const error = thrown(() => requireStable(0, 'checkout-changed-during-sync'));
  expect(error).toBeInstanceOf(RetryOrRefuse);
  expect(error).not.toBeInstanceOf(IncompatibleOrDamaged);
  const retry = error as RetryOrRefuse;
  expect(retry.reason).toBe('checkout-changed-during-sync');
  expect(retry.message).toBe('checkout-changed-during-sync');
  expect(retry.name).toBe('RetryOrRefuse');
});

test('each reason names the ruling 136 §5 condition of its own class', () => {
  const damage = thrown(() => requireIntact(null, 'unproved-predecessor-source-order')) as IncompatibleOrDamaged;
  expect(damage.condition).toBe('verified-corruption');
  const retry = thrown(() => requireStable(undefined, 'unreadable-required-input')) as RetryOrRefuse;
  expect(retry.condition).toBe('unreadable-input');
});

// The closed reason lists and the narrowing are types. Vitest strips types
// without checking them, and tsconfig.json checks src/ only, so these tests
// compile snippets that import the module with the repository's TypeScript
// and read the compiler's diagnostics.

const MODULE = path.resolve(__dirname, '../src/shared/replay-refusals.ts');
const SNIPPET = path.join(path.dirname(MODULE), '__replay_refusals_snippet__.ts');
const OPTIONS: ts.CompilerOptions = {
  strict: true, noEmit: true, skipLibCheck: true, types: [],
  target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts'],
  module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10,
};

/** Compile `lines` as one file beside the module; return each diagnostic of that file as `line: TScode`. */
function diagnostics(lines: readonly string[]): string[] {
  const source = [
    "import { IncompatibleOrDamaged, RetryOrRefuse, requireIntact, requireStable } from './replay-refusals';",
    "import type { IntactReason, StableReason } from './replay-refusals';",
    ...lines,
    'export { IncompatibleOrDamaged, RetryOrRefuse, requireIntact, requireStable };',
    'export type Reasons = [IntactReason, StableReason];',
  ].join('\n');
  const host = ts.createCompilerHost(OPTIONS, true);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (name, version, ...rest) =>
    path.resolve(name) === SNIPPET ? ts.createSourceFile(name, source, version, true) : getSourceFile(name, version, ...rest);
  host.fileExists = name => path.resolve(name) === SNIPPET || fileExists(name);
  host.readFile = name => path.resolve(name) === SNIPPET ? source : readFile(name);
  const program = ts.createProgram([SNIPPET], OPTIONS, host);
  const file = program.getSourceFile(SNIPPET);
  expect(file, 'the snippet compiled').toBeDefined();
  expect(program.getSourceFile(MODULE), 'the snippet imported src/shared/replay-refusals.ts').toBeDefined();
  return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(diagnostic =>
    `${file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1 - 2}: TS${diagnostic.code}`);
}

// Line numbers below count the snippet's own lines from 1.
test('IncompatibleOrDamaged takes only reasons from its own list', () => {
  expect(diagnostics([
    "requireIntact(true, 'damaged-prior-dependency-guard');",
    "new IncompatibleOrDamaged('unrecorded-predecessor-source-paths');",
    "export const listed: IntactReason = 'unproved-predecessor-source-order';",
    "requireIntact(true, 'unselected-incident-edge');",
    "requireIntact(true, 'checkout-changed-during-sync');",
    "new IncompatibleOrDamaged('unselected-incident-edge');",
    "export const unlisted: IntactReason = 'unselected-incident-edge';",
    "export const crossed: IntactReason = 'overlay-lock-unavailable';",
  ])).toEqual(['4: TS2345', '5: TS2345', '6: TS2345', '7: TS2322', '8: TS2322']);
});

test('RetryOrRefuse takes only reasons from its own list', () => {
  expect(diagnostics([
    "requireStable(true, 'checkout-changed-during-sync');",
    "new RetryOrRefuse('overlay-lock-unavailable');",
    "export const listed: StableReason = 'unreadable-required-input';",
    "requireStable(true, 'unselected-incident-edge');",
    "requireStable(true, 'damaged-prior-dependency-receipt');",
    "new RetryOrRefuse('unselected-incident-edge');",
    "export const unlisted: StableReason = 'unselected-incident-edge';",
    "export const crossed: StableReason = 'damaged-prior-dependency-guard';",
  ])).toEqual(['4: TS2345', '5: TS2345', '6: TS2345', '7: TS2322', '8: TS2322']);
});

// The two tests above cross sampled reasons. This one reads both whole lists: a reason on both
// makes their intersection that reason, not never.
test('no reason is on both lists', () => {
  expect(diagnostics([
    'export const disjoint: [IntactReason & StableReason] extends [never] ? true : false = true;',
    // The controls: the same check holds for two local lists that share no member and fails for two that share one.
    "type ApartLeft = 'left-only';",
    "type ApartRight = 'right-only';",
    'export const apart: [ApartLeft & ApartRight] extends [never] ? true : false = true;',
    "type SharedLeft = 'left-only' | 'on-both';",
    "type SharedRight = 'right-only' | 'on-both';",
    'export const shared: [SharedLeft & SharedRight] extends [never] ? true : false = true;',
  ])).toEqual(['7: TS2322']);
});

test('requireIntact and requireStable narrow the value they check', () => {
  expect(diagnostics([
    'declare const intact: string | undefined;',
    'declare const stable: string | undefined;',
    'declare const unchecked: string | undefined;',
    "requireIntact(intact, 'damaged-prior-dependency-receipt');",
    "requireStable(stable, 'unreadable-required-input');",
    'export const narrowed: number[] = [intact.length, stable.length];',
    // The control: a value that no helper checked is still possibly undefined.
    'export const control: number = unchecked.length;',
  ])).toEqual(['7: TS18048']);
});
