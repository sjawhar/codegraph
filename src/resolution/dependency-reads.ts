import type { ResolutionDependencyCapture } from '../shared/resolution-dependencies';
import { isDeclarationFile } from './ambient-modules';
import { getPythonModuleLayout } from './import-resolver';
import { observeInputText } from './input-reader';
import type { Node } from '../types';
import { observeResolutionView, type ResolutionContext } from './types';

/** Context properties the view answers itself; every other method goes through `observe`. */
type ViewAnswered = 'input' | 'observeDependency' | 'captureDependencyMemo' | 'replayDependencyMemo' |
  'getPythonModuleLayout' | 'getDeclarationFiles' | 'observePythonLookup' | 'isOutOfRepoImport' | 'isDeclaredPackage' |
  'narrowSourceRead';

/**
 * Every ResolutionContext method a resolver reads through the observed view.
 * `observe` has a case for each, so a method added to the context does not
 * compile until it posts a typed key or names who posts its reads.
 */
export type ObservedContextMethod = Exclude<keyof ResolutionContext, ViewAnswered>;

/**
 * The capture members the observer posts through; the resolver's capture and `SynthesisReads` both have them.
 * `narrowSourceRead` (L9 go-header) only the resolver's capture has: without it the view answers none, and a
 * header reader reads and posts the whole source as before.
 */
export type ResolutionReadCapture = Pick<ResolutionDependencyCapture, 'read' | 'captureMemo' | 'replayMemo' | 'readHierarchy'> &
  Partial<Pick<ResolutionDependencyCapture, 'narrowSourceRead'>>;

/** Observe capability answers after the capability's cache, not just its SQL. */
export function observeResolutionContext(context: ResolutionContext, capture: ResolutionReadCapture): ResolutionContext {
  const reads = new Map<ObservedContextMethod, (...args: never[]) => unknown>();
  const observeDependency = capture.read.bind(capture);
  const captureMemo = capture.captureMemo.bind(capture);
  const replayMemo = capture.replayMemo.bind(capture);
  const narrowSourceRead = capture.narrowSourceRead?.bind(capture);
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
      if (property === 'narrowSourceRead') return narrowSourceRead;
      if (property === 'getPythonModuleLayout') return pythonLayout;
      if (property === 'getDeclarationFiles') return declarationFiles;
      if (property === 'observePythonLookup') return observePythonLookup;
      if (property === 'isOutOfRepoImport') return classifyImport;
      if (property === 'isDeclaredPackage') return declaredPackage;
      const method = property as ObservedContextMethod;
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
      // Keyed by the roots fingerprint read: the change side touches a posted fingerprint
      // only when the target's root set differs from it (dependency-selection.ts).
      case 'pythonSearchRoots': capture.read('python-root-set', typeof answer === 'string' ? answer : ''); break;
    }
  }

  function observe(method: ObservedContextMethod, args: unknown[], answer: unknown) {
    const first = typeof args[0] === 'string' ? args[0] : '';
    const empty = answer == null || answer === false || Array.isArray(answer) && answer.length === 0;
    switch (method) {
      // These callbacks forward to observed capabilities or change a cache.
      case 'rememberNode':
      case 'resolveImport':
      case 'resolveModuleFile':
      case 'noteModuleConfigFile': break;
      // These read through the input reader, which posts each operation for the active reader (input-reader.ts).
      case 'listDirectories':
      case 'readCSharpProjectFiles':
      case 'readVbProjectInfo':
      case 'getCppIncludeDirs':
      case 'getCargoCrates': break;
      // codegraph.json through the input reader; the include index through a dependency memo
      // that posts its reads (resolution/index.ts inferredPhpWebRoots).
      case 'getPhpWebRoot': break;
      // Only the witness view supplies it, and its closure posts the files it read (resolution/index.ts).
      case 'goUnreadMethod': break;
      // Posts its own go-module-layout keys on every call (ReferenceResolver createContext).
      case 'getGoPackageDir': break;
      case 'getNodesByName': capture.read('name', first, empty); break;
      case 'isAbsentName': capture.read('name', first, answer === true); break;
      case 'getNodesByLowerName': capture.read('lower-name', lowerAsciiLetters(first), empty); break;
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
      // A member's own edit is seen through its source; a file that starts to match, through this.
      case 'filesInContentClass': capture.read('content-class', first, empty); break;
      // The same key: the caller's own read of the list keys which files are asked about.
      case 'filesInContentClassAmong': capture.read('content-class', first, empty); break;
      // The indexed files directly in the directory ('' is the root), as QueryBuilder.getFilesInDirectory
      // lists them: a source that enters or leaves the directory changes the answer, and an edit in place
      // or a file added anywhere else does not (ruling 206, in the resolver view; C2Review M4).
      case 'getFilesInDirectory': capture.read('directory-files', first, empty); break;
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
      case 'getAmbientDeclaration':
      case 'getWitnessedAmbientModuleScan': capture.read('ambient', 'declaration-files', empty); break;
      case 'getCppIncludeNodes': {
        // Every C and C++ import node: a changed one touches its language's key.
        const includes = (answer ?? []) as readonly Pick<Node, 'language'>[];
        for (const language of ['c', 'cpp']) {
          capture.read('language-kind', JSON.stringify([language, 'import']), !includes.some(n => n.language === language));
        }
        break;
      }
      // The answers are resolver inputs: the workspace map (the derived `workspace-fingerprint`
      // input) and the alias map of each config folder (the derived `alias-map` input). Each
      // reader posts the input operation, also from the memo (captureInputMemo), and the keyed
      // sync compares the operation's digest: a manifest version or a tsconfig option that moves
      // neither map re-runs no reader.
      case 'getWorkspacePackages':
      case 'getProjectAliases':
      case 'getNearestAliases': break;
      // The Python root set a keyed sync staged (ruling 202): valid while ('python-root-set','') is
      // untouched, and the selection touches it for every change that can move a root.
      case 'stagedPythonRoots': capture.read('python-root-set', ''); break;
      default: unkeyed(method);
    }
  }
}

/** A method `observe` has no case for: a compile error, and a loud failure if a view is handed one anyway. */
function unkeyed(method: never): never {
  throw new Error(`ResolutionContext.${String(method)} posts no dependency key (resolution/dependency-reads.ts observe)`);
}

/**
 * `text` with A-Z lowered and every other character kept: the `lower-name`
 * read's key. On ASCII text that is `toLowerCase`, one native call, not a
 * call per capital letter.
 */
function lowerAsciiLetters(text: string): string {
  return /[^\x00-\x7f]/.test(text) ? text.replace(/[A-Z]/g, letter => letter.toLowerCase()) : text.toLowerCase();
}
