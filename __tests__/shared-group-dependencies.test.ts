import { expect, it } from 'vitest';
import { witnessedGroupContacts } from '../src/shared/reference-group-dependencies';
import { fingerprintReferenceProbe, FRAMEWORK_NOOP_VERSION } from '../src/shared/reference-witnesses';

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

it('classifies filtered TS only with a matching outside selector and no import or base-view reads', () => {
  const scope = [
    [JSON.stringify(['classExpressionView', []]), fingerprintReferenceProbe(true)],
    [JSON.stringify(['filteredTypeScriptScope', ['caller.ts']]), fingerprintReferenceProbe(true)],
    [JSON.stringify(['frameworkNoopOrder', [FRAMEWORK_NOOP_VERSION]]), fingerprintReferenceProbe(true)],
    [JSON.stringify(['getNodesByName', ['target']]), fingerprintReferenceProbe([])],
  ];
  const classify = (method: string, args: unknown[], answer: unknown) =>
    witnessedGroupContacts(JSON.stringify([...scope, [JSON.stringify([method, args]), fingerprintReferenceProbe(answer)]]), 'typescript');
  expect(classify('getImportMappings', ['caller.ts', 'typescript'], [])).toEqual([
    ['graph-file', 'caller.ts'], ['name', 'target'], ['source', 'caller.ts'],
  ]);
  expect(classify('getImportMappings', ['caller.ts', 'typescript'], [{ source: './target' }])).toBeUndefined();
  expect(classify('base:getNodesByName', ['target'], [])).toBeUndefined();
  expect(witnessedGroupContacts(JSON.stringify(scope.slice(1)), 'typescript')).toBeUndefined();
});
