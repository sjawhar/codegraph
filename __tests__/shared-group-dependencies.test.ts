import { expect, it } from 'vitest';
import { witnessedGroupContacts } from '../src/shared/reference-group-dependencies';

function probes(...keys: Array<[string, unknown[]]>): string {
  return JSON.stringify(keys.map((key) => [JSON.stringify(key), '0111111111111111111111111111111111111111111111111111111111111111']));
}

it('indexes negative name and ordered member ranges as well as direct source observations', () => {
  const contents = probes(['knownName', ['PreviouslyMissing']], ['getMethodMatches', ['T', 'Work', 'go']],
    ['getNodesInFileNamed', ['pkg/third.go', 'T']], ['readFile', ['pkg/caller.go']]);
  expect(witnessedGroupContacts(contents)).toEqual([
    ['name', 'PreviouslyMissing'], ['name', 'Work'], ['graph-file', 'pkg/third.go'], ['source', 'pkg/caller.go'],
  ]);
});

it.each([
  probes(['fileExists', ['ignored/generated.ts']]),
  probes(['getNodesByLowerName', ['lowercase']]),
  probes(['getSuperclassNodes', ['type:node']]),
  probes(['readFile', ['../untracked']]),
  probes(['getNodesByName', []]),
  'not-a-witness',
])('refuses a dependency with no audited change envelope: %s', (input) => {
  expect(witnessedGroupContacts(input)).toBeUndefined();
});
