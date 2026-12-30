import { safeJsonParse } from '../utils';
import { fingerprintReferenceProbe, FRAMEWORK_NOOP_VERSION } from './reference-witnesses';

export type GroupContact = readonly [kind: 'name' | 'lower-name' | 'qualified' | 'node' | 'graph-file' | 'source' | 'ambient' | 'framework' |
  'python-module-file' | 'python-module-dir' | 'python-root-head' | 'python-folder-suffix', key: string];

function validRelative(file: string): boolean {
  return !!file && !file.startsWith('/') && !file.includes('\\') && !file.includes('\0') &&
    file.split('/').every((segment) => segment !== '.' && segment !== '..' && segment.length > 0);
}

const TRUE = fingerprintReferenceProbe(true);
const FALSE = fingerprintReferenceProbe(false);
const EMPTY = fingerprintReferenceProbe([]);
const NONE = fingerprintReferenceProbe(null);
const BUILTIN_NOOP_ORDER = ['express', 'react', 'react-router'] as const;

/** Map a recorded lookup to every input key whose change could alter that result. */
export function witnessedGroupContacts(serialized: string,
  language: 'go' | 'typescript' | 'javascript' | 'python' = 'go', permitFiltered = true): GroupContact[] | undefined {
  const probes = safeJsonParse<unknown>(serialized, null);
  if (!Array.isArray(probes) || !probes.length || probes.length > 256) return undefined;
  const contacts: GroupContact[] = [];
  let plainJavaScript = false;
  let tsScope: 'plain' | 'filtered' | undefined;
  let tsSelector: boolean | undefined;
  let pythonScope = false;
  let pythonLayout = false;
  let pythonRoots = false;
  let readsImports = false;
  let frameworkNoopOrder: string[] | undefined;
  let resolvedFrameworkOrder: string | undefined;
  const frameworkNoops: string[] = [];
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
      case 'getNodesByLowerName':
        if (language !== 'python' || typeof first !== 'string' || args.length !== 1) return undefined;
        // The name index uses SQLite lower(), which folds only ASCII.
        contacts.push(['lower-name', first.replace(/[A-Z]/g, letter => letter.toLowerCase())]);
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
        if (method === 'getImportMappings' || method === 'getReExports') {
          if (language === 'python' && (args.length !== 2 || second !== 'python')) return undefined;
          if (method === 'getReExports' || probe[1] !== EMPTY) readsImports = true;
        }
        // The parser reads the requested file even where it finds no
        // mappings or re-exports. Keep its source key, including a miss.
        if (typeof first !== 'string' || !validRelative(first)) return undefined;
        contacts.push(['source', first]);
        break;
      case 'plainPythonScope':
        if (language !== 'python' || pythonScope || args.length !== 0 || probe[1] !== TRUE) return undefined;
        pythonScope = true;
        break;
      case 'getPythonModuleLayout':
        if (language !== 'python' || pythonLayout || args.length !== 0) return undefined;
        pythonLayout = true;
        break;
      case 'pythonSearchRoots':
        if (language !== 'python' || pythonRoots || args.length !== 0) return undefined;
        // The group verifier compares the current roots and reach, including
        // changes caused by build and tool configs outside the indexed files.
        pythonRoots = true;
        break;
      case 'pythonModuleFile':
      case 'pythonPackageInit':
      case 'pythonModuleDirectory':
      case 'pythonFolderSuffix': {
        if (language !== 'python' || args.length !== 1 || typeof first !== 'string' || !validRelative(first) ||
          (probe[1] !== FALSE && probe[1] !== TRUE)) return undefined;
        if (method === 'pythonPackageInit' && first.split('/').at(-1) !== '__init__.py') return undefined;
        const kind = method === 'pythonModuleDirectory' ? 'python-module-dir' :
          method === 'pythonFolderSuffix' ? 'python-folder-suffix' : 'python-module-file';
        contacts.push([kind, first]);
        break;
      }
      case 'pythonRootHeads':
        if (language !== 'python' || args.length !== 1 || typeof first !== 'string' || !/^\w+$/.test(first)) return undefined;
        contacts.push(['python-root-head', first]);
        break;
      case 'plainJavaScriptScope':
        if (language !== 'javascript' || plainJavaScript || args.length !== 0 || probe[1] !== TRUE) return undefined;
        plainJavaScript = true;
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
        if ((language !== 'typescript' && language !== 'javascript') || tsSelector !== undefined || args.length !== 0 ||
          (probe[1] !== FALSE && probe[1] !== TRUE)) return undefined;
        tsSelector = probe[1] === TRUE;
        break;
      case 'getWorkspacePackages':
        if (language === 'go' || args.length !== 0 || probe[1] !== NONE) return undefined;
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
      case 'frameworkNoopOrder': {
        if (language !== 'typescript' || frameworkNoopOrder || first !== FRAMEWORK_NOOP_VERSION || probe[1] !== TRUE) return undefined;
        const names = args.slice(1);
        const expected = BUILTIN_NOOP_ORDER.filter(name => names.includes(name));
        if (expected.length !== names.length || !expected.every((name, i) => name === names[i])) return undefined;
        frameworkNoopOrder = expected;
        break;
      }
      case 'frameworkNoop':
        if (language !== 'typescript' || typeof first !== 'string' || typeof second !== 'string' || !validRelative(second) ||
          typeof args[2] !== 'string' || args.length !== 3 || probe[1] !== TRUE) return undefined;
        frameworkNoops.push(first);
        break;
      case 'frameworkOrder':
        if (first !== language) return undefined;
        resolvedFrameworkOrder = probe[1];
        break;
      case 'frameworkClaim':
        if (first !== language || typeof second !== 'string' || args.length !== 2 || probe[1] !== FALSE) return undefined;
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
  if (language === 'python' && (!pythonScope ||
    (resolvedFrameworkOrder !== undefined && resolvedFrameworkOrder !== EMPTY))) return undefined;
  if (language === 'javascript' && (!plainJavaScript || tsSelector !== false || readsImports ||
    (resolvedFrameworkOrder !== undefined && resolvedFrameworkOrder !== EMPTY))) return undefined;
  if (language === 'typescript' && !(tsScope === 'plain' && tsSelector === false ||
    permitFiltered && tsScope === 'filtered' && tsSelector === true && !readsImports)) return undefined;
  if (language === 'typescript' && (!frameworkNoopOrder ||
    frameworkNoopOrder.length !== frameworkNoops.length ||
    !frameworkNoopOrder.every((name, i) => name === frameworkNoops[i]) ||
    (resolvedFrameworkOrder !== undefined && resolvedFrameworkOrder !== fingerprintReferenceProbe(frameworkNoopOrder)))) return undefined;
  return contacts;
}
