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
 */
import { describe, expect, test } from 'vitest';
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
});
