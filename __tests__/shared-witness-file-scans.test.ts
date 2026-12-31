/**
 * A base build captures each reference through its own witness view, and a
 * memo kept per resolution context is refilled for every view. When the fill
 * scans a whole file, a witnessed build scans each file once per reference
 * where a plain build scans it once (#3501's shape, on every file of a base).
 *
 * This counts whole-file scans by the function that runs them: every regular
 * expression run from the start of a fixture file's text, and every split of
 * it. Each build runs twice, with FEW and with MANY references of each kind in
 * each caller file. A function whose scans grow with the references more in a
 * witnessed build than in a plain one runs a per-context cache this class
 * defeats, unless it is listed in KNOWN with the reason it stays. Passes a
 * witnessed build adds once per file (raw facts) do not grow, so they pass.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph from '../src';

/** References of each kind written into each caller file, in the two builds compared. */
const FEW = 2;
const MANY = 8;

/** Functions that still scan a file once per witnessed reference, each with the reason it stays. */
const KNOWN: Record<string, string> = {};

const files = (calls: number): Record<string, string> => {
  const repeat = (line: string) => Array.from({ length: calls }, () => line).join('\n');
  return {
    'lib.ts': [
      'export function helper(): number { return 1; }',
      'export class Store { get(): number { return 1; } put(value: number): void { void value; } }',
      'export const store = new Store();',
      'export default function Engine(): number { return 2; }',
      'export function orphan(): number { return 4; }',
      'export const MARKER_LIB_TS = 1;',
    ].join('\n'),
    'lazy.ts': 'export function later(): number { return 3; }\nexport const MARKER_LAZY_TS = 1;\n',
    'app.ts': [
      "import Engine, { helper, store, Store } from './lib';",
      'export const MARKER_APP_TS = 1;',
      'class Runner {',
      '  private local = new Store();',
      '  step(): number { return 1; }',
      '  run(): void {',
      repeat('    this.step(); this.local.get(); Engine(); helper(); store.put(1);'),
      '  }',
      '}',
      'export async function drive(): Promise<void> {',
      "  const lazy = await import('./lazy');",
      '  const runner = new Runner();',
      // `orphan` is not imported: the name matcher judges each bare call, and asks whether an import binds it outside.
      repeat('    lazy.later(); runner.run(); helper(); orphan();'),
      '}',
    ].join('\n'),
    'lib.py': 'MARKER_LIB_PY = 1\n\ndef helper():\n    return 1\n\nclass Store:\n    def get(self):\n        return 1\n',
    'app.py': [
      'from lib import helper, Store',
      'MARKER_APP_PY = 1',
      'def drive():',
      '    store = Store()',
      repeat('    helper()\n    store.get()'),
      '',
    ].join('\n'),
    'go.mod': 'module example.com/scan\n\ngo 1.21\n',
    'lib.go': 'package main\n\nconst MarkerLibGo = 1\n\nfunc Helper() int { return 1 }\n\ntype Store struct{}\n\nfunc (s *Store) Get() int { return 1 }\n',
    'main.go': [
      'package main',
      '',
      'const MarkerMainGo = 1',
      '',
      'func main() {',
      '\ts := &Store{}',
      repeat('\tHelper()\n\ts.Get()'),
      '}',
      '',
    ].join('\n'),
  };
};

/** Whole-file scans during one build, by the first source function on the stack. */
async function scansByFunction(capture: boolean, calls: number): Promise<Map<string, number>> {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-file-scans-'));
  const root = path.join(workArea, 'checkout');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const contents = files(calls);
  for (const [file, text] of Object.entries(contents)) fs.writeFileSync(path.join(root, file), text);
  // A subject is a fixture file's text, or a same-length rewrite of it (comments blanked), by its marker.
  const markers = Object.values(contents).flatMap(text => {
    const marker = /MARKER_\w+|Marker\w+/.exec(text)?.[0];
    return marker ? [{ length: text.length, marker }] : [];
  });
  const isFileText = (subject: unknown): boolean => typeof subject === 'string' &&
    markers.some(({ length, marker }) => subject.length >= length * 0.9 && subject.length <= length * 1.1 && subject.includes(marker));
  const counts = new Map<string, number>();
  const count = () => {
    const frame = new Error().stack!.split('\n').slice(3).find(line => /[\\/]src[\\/]/.test(line));
    const name = frame ? /at (?:async )?([\w$.<>]+) \(/.exec(frame)?.[1] ?? frame.trim() : '(outside src)';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  const exec = RegExp.prototype.exec;
  const split = String.prototype.split;
  // Every regular expression operation on a string reaches `exec`; a global or sticky one scans from lastIndex 0 once per pass.
  RegExp.prototype.exec = function (this: RegExp, subject: string) {
    if ((!(this.global || this.sticky) || this.lastIndex === 0) && isFileText(subject)) count();
    return exec.call(this, subject);
  };
  String.prototype.split = function (this: string, ...args: [never, never]) {
    if (typeof args[0] === 'string' && isFileText(this)) count();
    return split.apply(this, args);
  };
  let graph: CodeGraph | undefined;
  try {
    graph = await CodeGraph.init(root, { silent: true });
    const built = await graph.indexAll(capture ? { captureRawFacts: true, captureReferenceWitnesses: true } : {});
    expect(built).toMatchObject({ success: true, filesErrored: 0 });
  } finally {
    RegExp.prototype.exec = exec;
    String.prototype.split = split;
    graph?.close();
    fs.rmSync(workArea, { recursive: true, force: true });
  }
  return counts;
}

it('scans no file more often per reference in a witnessed build than in a plain one', async () => {
  const growth = async (capture: boolean) => {
    const few = await scansByFunction(capture, FEW);
    const many = await scansByFunction(capture, MANY);
    return new Map([...new Set([...few.keys(), ...many.keys()])].map(name =>
      [name, { few: few.get(name) ?? 0, many: many.get(name) ?? 0 }]));
  };
  const plain = await growth(false);
  const witnessed = await growth(true);
  // The instrument sees a scan this class is known for, in both builds.
  expect(plain.get('dynamicImportScan')?.few).toBeGreaterThan(0);
  expect(witnessed.get('dynamicImportScan')?.few).toBeGreaterThan(0);
  const grows = (counts: { few: number; many: number } | undefined) => counts ? counts.many - counts.few : 0;
  const perReference = [...witnessed]
    .filter(([name, counts]) => grows(counts) > grows(plain.get(name)))
    .map(([name, counts]) => {
      const flat = plain.get(name) ?? { few: 0, many: 0 };
      return `${name}: plain ${flat.few} -> ${flat.many}, witnessed ${counts.few} -> ${counts.many}`;
    })
    .sort();
  console.log(['scans that grow with references only when witnessed:', ...perReference].join('\n  '));
  expect(perReference.filter(line => !(line.split(':')[0]! in KNOWN))).toEqual([]);
  // A listed function that no longer scans per reference is taken off the list.
  expect(Object.keys(KNOWN).filter(name => !perReference.some(line => line.startsWith(`${name}:`)))).toEqual([]);
}, 240_000);
