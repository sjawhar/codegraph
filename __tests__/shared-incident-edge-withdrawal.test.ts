/**
 * INFRA-6812 L9Incident: an old edge between two declarations of one replaced
 * file must be withdrawn by the keyed sync, never left for D3's carry check.
 *
 * Legion PR 11785 (performance Job 5428e548): `sync` exited 1 with "Incident
 * edge -584579 (constant -> constant, references) reaches a node whose answer
 * changed, but no selected producer withdrew it". Both constants are in one
 * edited TypeScript file (`const B = dirname(...)`, `const A = resolve(B, ...)`),
 * and lines removed above them move both. codegraph's tree (tester H3) showed
 * the same message when a file whose function reads a module constant
 * (`CACHE.get(...)`) was deleted.
 *
 * Extraction writes three kinds of edge between the nodes of one file: each
 * `contains`, a same-file value read (`references`, valueRef, from the wasm
 * extractor and the kernel for every language) and a Vue template's call of its
 * component's own method (`calls`, vue-extractor.ts). Each is withdrawn whether
 * the old row is the base's or a prior overlay's.
 */
import { describe, expect, test } from 'vitest';
import { expectKeyedParity, runSteps } from './shared-keyed-steps-fixture';
import { expectKeyedTargetParity, runMemoCase } from './shared-memo-fixture';

const PATHS_BEFORE = [
  "import { dirname, resolve } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  '// padding one',
  '// padding two',
  '',
  'const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));',
  '',
  "const PACKED_DIRECTORY = resolve(MODULE_DIRECTORY, 'skills');",
  '',
  'export function packedDirectory(): string {',
  '  return PACKED_DIRECTORY;',
  '}',
  '',
].join('\n');

const OPTIONS_COMPONENT = [
  '<template>',
  '  <p>{{ total(items) }}</p>',
  '  <button @click="submit(form)">send</button>',
  '</template>',
  '',
  '<script>',
  'export default {',
  '  methods: {',
  '    total(items) { return items.length },',
  '    submit(form) { return form }',
  '  }',
  '}',
  '</script>',
  '',
].join('\n');

const ownCall = (edge: string) => edge.includes('"calls"') && edge.includes('src/Options.vue:submit');

const CACHE_FILE = [
  'const CACHE = new Map<string, number>();',
  '',
  'export function lookup(content: string): number {',
  '  const cached = CACHE.get(content);',
  '  if (cached !== undefined) return cached;',
  '  CACHE.set(content, content.length);',
  '  return content.length;',
  '}',
  '',
].join('\n');

describe('an old edge between declarations of a replaced file', () => {
  test('lines removed above two module constants, one reading the other: keyed, equal to a fresh index', async () => {
    const run = await runMemoCase({
      before: {
        'src/paths.ts': PATHS_BEFORE,
        'src/use.ts': "import { packedDirectory } from './paths';\nexport const skills = packedDirectory();\n",
      },
      change: { 'src/paths.ts': PATHS_BEFORE.replace('// padding one\n// padding two\n', '') },
    });
    expect(run.parent.edges.some(edge => edge.includes('MODULE_DIRECTORY')), run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  test('a deleted file whose function reads a module constant: keyed, equal to a fresh index', async () => {
    const run = await runMemoCase({
      before: {
        'src/cache.ts': CACHE_FILE,
        'src/use.ts': "export function use(): number {\n  return 1;\n}\n",
      },
      change: { 'src/cache.ts': null },
    });
    expect(run.parent.edges.some(edge => edge.includes('CACHE')), run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  test('a function stops reading a module constant and no declaration moves: keyed, equal to a fresh index', async () => {
    const before = 'const LIMIT = 3;\n\nexport function limit(): number {\n  return LIMIT;\n}\n';
    const run = await runMemoCase({
      before: { 'src/limit.ts': before, 'src/use.ts': "import { limit } from './limit';\nexport const n = limit();\n" },
      change: { 'src/limit.ts': before.replace('return LIMIT;', 'return 3;    ') },
    });
    expect(run.parent.edges.some(edge => edge.includes('LIMIT')), run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  test('a line added above a Vue template call of its component\'s own method: keyed, equal to a fresh index', async () => {
    const run = await runMemoCase({
      before: { 'src/Options.vue': OPTIONS_COMPONENT },
      change: { 'src/Options.vue': OPTIONS_COMPONENT.replace('<template>\n', '<template>\n  <p>padding</p>\n') },
    });
    expect(run.parent.edges.some(ownCall), run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  test('a Vue template stops calling its component\'s own method and no declaration moves: keyed, equal to a fresh index', async () => {
    const run = await runMemoCase({
      before: { 'src/Options.vue': OPTIONS_COMPONENT },
      change: { 'src/Options.vue': OPTIONS_COMPONENT.replace('@click="submit(form)"', '@click="form"') },
    });
    expect(run.parent.edges.some(ownCall), run.parent.edges.join('\n')).toBe(true);
    expect(run.target.edges.some(ownCall), run.target.edges.join('\n')).toBe(false);
    expectKeyedTargetParity(run);
  }, 300_000);

  test('lines removed above a Python module constant that a function reads: keyed, equal to a fresh index', async () => {
    const before = '# padding\n\nLIMIT = 3\n\n\ndef limit():\n    return LIMIT\n\n\ndef twice():\n    return limit() * 2\n';
    const run = await runMemoCase({
      before: { 'src/limit.py': before, 'src/use.py': 'from limit import limit\n\nN = limit()\n' },
      change: { 'src/limit.py': before.replace('# padding\n\n', '') },
    });
    expect(run.parent.edges.some(edge => edge.includes('"references"') && edge.includes('src/limit.py:LIMIT')),
      run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  // Legion PR 11821 (census Job c8797a4a): edge -153057, retire_rules_test.go's test function -> its
  // file-scope `retirementTestConfigMap`; the edit deletes the file.
  test('a deleted Go file whose test function reads a file-scope constant: keyed, equal to a fresh index', async () => {
    const run = await runMemoCase({
      before: {
        'sandbox/retire.go': 'package sandbox\n\nfunc Retire(name string) string {\n\treturn name\n}\n',
        'sandbox/retire_test.go': [
          'package sandbox',
          '',
          'import "testing"',
          '',
          'const retirementTestConfigMap = "example-config"',
          '',
          'func TestRetire(t *testing.T) {',
          '\tif Retire(retirementTestConfigMap) != retirementTestConfigMap {',
          '\t\tt.Fatal("renamed")',
          '\t}',
          '}',
          '',
        ].join('\n'),
      },
      change: { 'sandbox/retire_test.go': null },
    });
    expect(run.parent.edges.some(edge => edge.includes('"references"') && edge.includes(':retirementTestConfigMap')),
      run.parent.edges.join('\n')).toBe(true);
    expectKeyedTargetParity(run);
  }, 300_000);

  describe('the old edge is a prior overlay\'s', () => {
    const reads = 'const LIMIT = 3;\n\nexport function limit(): number {\n  return LIMIT;\n}\n';
    const before = {
      'src/limit.ts': reads.replace('return LIMIT;', 'return 3;    '),
      'src/use.ts': "import { limit } from './limit';\nexport const n = limit();\n",
    };

    test('a line added above both ends of a read the prior sync wrote: keyed, equal to a fresh index', async () => {
      const run = await runSteps({ before, steps: [{ 'src/limit.ts': reads }, { 'src/limit.ts': `// padding\n${reads}` }] });
      expect(run.steps.map(step => step.target.edges.some(edge => edge.includes('"references"') &&
        edge.includes('src/limit.ts:LIMIT')))).toEqual([true, true]);
      run.steps.forEach((step, index) => expectKeyedParity(step, `step ${index + 1}`));
    }, 300_000);

    test('a read the prior sync wrote is removed and no declaration moves: keyed, equal to a fresh index', async () => {
      const run = await runSteps({
        before, steps: [{ 'src/limit.ts': reads }, { 'src/limit.ts': reads.replace('return LIMIT;', 'return 4;    ') }],
      });
      expect(run.steps.map(step => step.target.edges.some(edge => edge.includes('"references"') &&
        edge.includes('src/limit.ts:LIMIT')))).toEqual([true, false]);
      run.steps.forEach((step, index) => expectKeyedParity(step, `step ${index + 1}`));
    }, 300_000);
  });
});
