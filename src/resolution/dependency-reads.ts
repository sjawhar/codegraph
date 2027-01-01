import type { ResolutionDependencyCapture } from '../shared/resolution-dependencies';
import { isDeclarationFile } from './ambient-modules';
import { getPythonModuleLayout } from './import-resolver';
import { observeInputText } from './input-reader';
import type { Node } from '../types';
import { observeResolutionView, type ResolutionContext } from './types';

/** Observe capability answers after the capability's cache, not just its SQL. */
export function observeResolutionContext(context: ResolutionContext, capture: ResolutionDependencyCapture): ResolutionContext {
  const reads = new Map<keyof ResolutionContext, (...args: never[]) => unknown>();
  const observeDependency = capture.read.bind(capture);
  const captureMemo = capture.captureMemo.bind(capture);
  const replayMemo = capture.replayMemo.bind(capture);
  const pythonLayout = () => getPythonModuleLayout(context);
  const declarationFiles = () => {
    const files = context.getDeclarationFiles?.() ?? context.getAllFiles().filter(isDeclarationFile);
    capture.read('ambient', 'declaration-files');
    return files;
  };
  const input = observeInputText(context.input, (file, answer) => capture.read('source', file, answer === null));
  const isOutOfRepoImport = context.isOutOfRepoImport;
  const classifyImport: ResolutionContext['isOutOfRepoImport'] = isOutOfRepoImport &&
    ((source, file, language, view) => isOutOfRepoImport(source, file, language, view ?? observed));
  // The resolver posts what each scope manifest says of the name (declaredPackageKey) through the view.
  const isDeclaredPackage = context.isDeclaredPackage;
  const declaredPackage: ResolutionContext['isDeclaredPackage'] = isDeclaredPackage &&
    ((source, file, view) => isDeclaredPackage(source, file, view ?? observed));
  const observed: ResolutionContext = observeResolutionView(context, {
    get(target, property) {
      if (property === 'input') return input;
      if (property === 'observeDependency') return observeDependency;
      if (property === 'captureDependencyMemo') return captureMemo;
      if (property === 'replayDependencyMemo') return replayMemo;
      if (property === 'getPythonModuleLayout') return pythonLayout;
      if (property === 'getDeclarationFiles') return declarationFiles;
      if (property === 'observePythonLookup') return observePythonLookup;
      if (property === 'isOutOfRepoImport') return classifyImport;
      if (property === 'isDeclaredPackage') return declaredPackage;
      const method = property as keyof ResolutionContext;
      const original = target[method];
      if (typeof original !== 'function') return original;
      let wrapped = reads.get(method);
      if (!wrapped) {
        wrapped = (...args: never[]) => {
          const answer = (original as (...args: never[]) => unknown)(...args);
          observe(method, args, answer);
          return answer;
        };
        reads.set(method, wrapped);
      }
      return wrapped;
    },
  }, 'dependencies');
  return observed;

  function observePythonLookup(method: string, args: unknown[], answer: unknown) {
    const key = typeof args[0] === 'string' ? args[0] : '';
    switch (method) {
      case 'pythonModuleFile':
      case 'pythonPackageInit': capture.read('python-module-file', key, answer === false); break;
      case 'pythonModuleDirectory': capture.read('python-module-dir', key, answer === false); break;
      case 'pythonFolderSuffix': capture.read('python-folder-suffix', key, answer === false); break;
      case 'pythonRootHeads': capture.read('python-root-head', key); break;
      case 'pythonSearchRoots': capture.read('python-root-set', ''); break;
    }
  }

  function observe(method: keyof ResolutionContext, args: unknown[], answer: unknown) {
    const first = typeof args[0] === 'string' ? args[0] : '';
    const empty = answer == null || answer === false || Array.isArray(answer) && answer.length === 0;
    switch (method) {
      // These callbacks forward to observed capabilities or change a cache.
      case 'rememberNode':
      case 'resolveImport':
      case 'resolveModuleFile':
      case 'noteModuleConfigFile': break;
      case 'getNodesByName': capture.read('name', first, empty); break;
      case 'isAbsentName': capture.read('name', first, answer === true); break;
      case 'getNodesByLowerName': capture.read('lower-name', first.replace(/[A-Z]/g, letter => letter.toLowerCase()), empty); break;
      case 'getNodesByQualifiedName': capture.read('qualified', first, empty); break;
      case 'getNodeById': capture.read('node', first, empty); break;
      case 'getMethodMatches': capture.read('name', String(args[1]), empty); break;
      case 'getNodesInFileNamed': capture.read('file-name', JSON.stringify([first, args[1]]), empty); break;
      case 'getNodesInFile':
      case 'getExportedNodesInFile':
      case 'isIndexedFile':
      case 'fileHasExportedNode': capture.read('graph-file', first, empty); break;
      case 'readFile':
      case 'scanFile':
      case 'getFileLines':
      case 'fileContains':
      case 'getImportMappings':
      case 'getReExports': capture.read('source', first, empty); break;
      case 'fileExists': capture.read('path-exists', first, empty); break;
      case 'getNodesByKind':
      case 'iterateNodesByKind': capture.read('node-kind', first, empty); break;
      case 'getNodeNamesOfKinds': {
        for (const kind of args[1] as readonly string[]) capture.read('language-kind', JSON.stringify([first, kind]), empty);
        break;
      }
      case 'getAllFiles': capture.read('source-order', ''); break;
      case 'getProjectRoot': break;
      case 'getSuperclassNodes':
      case 'getSupertypeNodes':
        capture.readHierarchy(method === 'getSuperclassNodes' ? 'extends' : 'supertype', first, empty);
        for (const node of (answer ?? []) as readonly Node[]) capture.read('node', node.id, false);
        break;
      case 'getSupertypes':
        capture.readHierarchy('supertype-name', first, empty, String(args[1] ?? ''));
        for (const name of (answer ?? []) as readonly string[]) capture.read('name', name, false);
        break;
      case 'getAmbientDeclaration': capture.read('ambient', 'declaration-files', empty); break;
      case 'getGoPackageDir': capture.read('go-module-layout', '', empty); break;
      // The answers are resolver inputs: the workspace map (the derived `workspace-fingerprint`
      // input) and the alias map of each config folder (the derived `alias-map` input). Each
      // reader posts the input operation, also from the memo (captureInputMemo), and the keyed
      // sync compares the operation's digest: a manifest version or a tsconfig option that moves
      // neither map re-runs no reader.
      case 'getWorkspacePackages':
      case 'getProjectAliases':
      case 'getNearestAliases': break;
      default: capture.read('scope', 'project'); break;
    }
  }
}
