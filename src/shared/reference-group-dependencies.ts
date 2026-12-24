import { safeJsonParse } from '../utils';
import { fingerprintReferenceProbe } from './reference-witnesses';

export type GroupContact = readonly [kind: 'name' | 'qualified' | 'node' | 'graph-file' | 'source' | 'ambient' | 'framework', key: string];

function validRelative(file: string): boolean {
  return !!file && !file.startsWith('/') && !file.includes('\\') && !file.includes('\0') &&
    file.split('/').every((segment) => segment !== '.' && segment !== '..' && segment.length > 0);
}

const TRUE = fingerprintReferenceProbe(true);
const FALSE = fingerprintReferenceProbe(false);
const EMPTY = fingerprintReferenceProbe([]);
const NONE = fingerprintReferenceProbe(null);

/** Map a recorded lookup to every input key whose change could alter that result. */
export function witnessedGroupContacts(serialized: string, language: 'go' | 'typescript' = 'go',
  permitFiltered = true): GroupContact[] | undefined {
  const probes = safeJsonParse<unknown>(serialized, null);
  if (!Array.isArray(probes) || !probes.length || probes.length > 256) return undefined;
  const contacts: GroupContact[] = [];
  let tsScope: 'plain' | 'filtered' | undefined;
  let tsSelector: boolean | undefined;
  let readsImports = false;
  for (const probe of probes) {
    if (!Array.isArray(probe) || probe.length !== 2 || typeof probe[0] !== 'string' ||
      typeof probe[1] !== 'string' || !/^[0-9a-f]{64}$/.test(probe[1])) return undefined;
    const step = safeJsonParse<unknown>(probe[0], null);
    if (!Array.isArray(step) || step.length !== 2 || !Array.isArray(step[1])) return undefined;
    const [method, args] = step;
    const [first, second] = args;
    switch (method) {
      case 'knownName':
      case 'isAbsentName':
      case 'getNodesByName':
        if (typeof first !== 'string' || args.length !== 1) return undefined;
        contacts.push(['name', first]);
        break;
      case 'getMethodMatches':
        if (typeof first !== 'string' || typeof second !== 'string' || typeof args[2] !== 'string' || args.length !== 3) return undefined;
        contacts.push(['name', second]);
        break;
      case 'getNodesByQualifiedName':
        if (typeof first !== 'string' || args.length !== 1) return undefined;
        contacts.push(['qualified', first]);
        break;
      case 'nodeById':
      case 'getNodeById':
        if (typeof first !== 'string' || args.length !== 1) return undefined;
        contacts.push(['node', first]);
        break;
      case 'getNodesInFile':
      case 'getNodesInFileNamed':
      case 'getExportedNodesInFile':
      case 'fileHasExportedNode':
      case 'isIndexedFile':
        if (typeof first !== 'string' || !validRelative(first)) return undefined;
        contacts.push(['graph-file', first]);
        break;
      case 'readFile':
      case 'getFileLines':
      case 'scanFile':
      case 'fileContains':
      case 'getImportMappings':
      case 'getReExports':
        if (method === 'getImportMappings' && probe[1] !== EMPTY) readsImports = true;
        // Even a current empty re-export result uses a module-resolution path.
        if (method === 'getReExports') readsImports = true;
        if (typeof first !== 'string' || !validRelative(first)) return undefined;
        contacts.push(['source', first]);
        break;
      case 'plainTypeScriptScope':
        if (language !== 'typescript' || tsScope || args.length !== 0 || probe[1] !== TRUE) return undefined;
        tsScope = 'plain';
        break;
      case 'filteredTypeScriptScope':
        if (language !== 'typescript' || tsScope || args.length !== 1 || typeof first !== 'string' ||
          !validRelative(first) || probe[1] !== TRUE) return undefined;
        tsScope = 'filtered';
        contacts.push(['graph-file', first]);
        break;
      case 'classExpressionView':
        if (language !== 'typescript' || tsSelector !== undefined || args.length !== 0 ||
          (probe[1] !== FALSE && probe[1] !== TRUE)) return undefined;
        tsSelector = probe[1] === TRUE;
        break;
      case 'getWorkspacePackages':
        if (language !== 'typescript' || args.length !== 0 || probe[1] !== NONE) return undefined;
        break;
      case 'getGoPackageDir':
        // This query can change on a new or previously missing module file.
        // Recheck its actual result instead of inferring from indexed paths.
        if (language !== 'go' || typeof first !== 'string' || (second != null && (typeof second !== 'string' || !validRelative(second))) ||
          args.length > 2) return undefined;
        break;
      case 'ambientInputs':
        if (args.length) return undefined;
        contacts.push(['ambient', 'declaration-files']);
        break;
      case 'ambientTarget':
        if (typeof first !== 'string' || args.length !== 1) return undefined;
        contacts.push(['ambient', 'declaration-files'], ['node', first]);
        break;
      case 'frameworkOrder':
      case 'frameworkClaim':
        if (first !== language || language === 'typescript' && probe[1] !== (method === 'frameworkOrder' ? EMPTY : FALSE)) return undefined;
        contacts.push(['framework', probe[1]]);
        break;
      case 'frameworkResult':
        // The Go fallback has no direct filesystem or edge reads. Its
        // source and graph lookups are also recorded as their own contacts.
        if (first !== 'go' || second !== 'go') return undefined;
        break;
      default:
        return undefined;
    }
  }
  if (language === 'typescript' && !(tsScope === 'plain' && tsSelector === false ||
    permitFiltered && tsScope === 'filtered' && tsSelector === true && !readsImports)) return undefined;
  return contacts;
}
