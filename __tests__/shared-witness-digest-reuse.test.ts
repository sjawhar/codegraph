/**
 * A base build captures each reference through its own witness view and
 * digests every probe answer the reference observes. A file's import mappings
 * are one array the resolver keeps for the file, observed by every reference
 * in it that resolves through an import. A frozen array's digest is kept by
 * the array, but only Python's arrays were frozen, so a TypeScript file's
 * array was serialized again for every observation: a CPU profile of a base
 * build of this repository's own tree put a tenth of the resolve stage in
 * that serialization. An import-mapping array is serialized for its digest
 * once, whatever its language, and its digest is the same.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph from '../src';

const CALLS = 8;

const repeat = (line: string) => Array.from({ length: CALLS }, () => line).join('\n');

const FILES: Record<string, string> = {
  'lib.ts': 'export function helper(): number { return 1; }\nexport function other(): number { return 2; }\n',
  'app.ts': [
    "import { helper, other } from './lib';",
    'export function drive(): void {',
    repeat('  helper(); other();'),
    '}',
    '',
  ].join('\n'),
  'lib.py': 'def helper():\n    return 1\n',
  'app.py': ['from lib import helper', 'def drive():', repeat('    helper()'), ''].join('\n'),
};

/** An import-mapping array: a list of objects that each name a local binding and its source. */
function isImportMappings(value: unknown): value is ReadonlyArray<{ localName: string; source: string }> {
  return Array.isArray(value) && value.length > 0 && value.every(entry =>
    entry !== null && typeof entry === 'object' && typeof entry.localName === 'string' && typeof entry.source === 'string');
}

it('serializes each import-mapping array once for its witness digests', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-digest-reuse-'));
  const root = path.join(workArea, 'checkout');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(root, file), text);
  const stringify = JSON.stringify;
  // Each import-mapping array serialized for a witness digest, with how often, by the import source it lists.
  const digested = new Map<object, { sources: string; count: number }>();
  JSON.stringify = function (this: JSON, ...args: Parameters<typeof JSON.stringify>) {
    const [value] = args;
    if (isImportMappings(value) && new Error().stack!.includes('at fingerprint ')) {
      const seen = digested.get(value) ?? { sources: [...new Set(value.map(entry => entry.source))].join(','), count: 0 };
      seen.count++;
      digested.set(value, seen);
    }
    return stringify.apply(this, args);
  } as typeof JSON.stringify;
  let graph: CodeGraph | undefined;
  try {
    graph = await CodeGraph.init(root, { silent: true });
    const built = await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true });
    expect(built).toMatchObject({ success: true, filesErrored: 0 });
  } finally {
    JSON.stringify = stringify;
    graph?.close();
    fs.rmSync(workArea, { recursive: true, force: true });
  }
  const counts = [...digested.values()].map(({ sources, count }) => `${sources}: ${count}`).sort();
  // The instrument sees both files' arrays: TypeScript's `./lib` and Python's `lib`.
  expect(counts.some(line => line.startsWith('./lib:'))).toBe(true);
  expect(counts.some(line => line.startsWith('lib:'))).toBe(true);
  // At 5bb52cd8 app.ts's array is serialized once per observation (`./lib: 36`); Python's frozen one once.
  expect(counts.filter(line => !line.endsWith(': 1'))).toEqual([]);
});
