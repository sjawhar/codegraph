import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { createImportReader } from '../src/resolution/module-importers';

const run = promisify(execFile);
const repo = path.resolve(__dirname, '..');
const linux = process.platform === 'linux';
const childTimeout = 40_000;

// A synchronous FIFO read can block the test worker. Load the source in a
// separate process so the test can kill a blocked reader or writer.
const loadSource = `
  const fs = require('node:fs');
  const ts = require('typescript');
  require.extensions['.ts'] = (module, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    module._compile(outputText, filename);
  };
  const [root, file] = process.argv.slice(1);
`;

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebind-reader-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function write(file: string, text: string): void {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

async function checkFifo(file: string, text: string, probe: string, check: (output: string) => void): Promise<void> {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  execFileSync('mkfifo', [absolute], { timeout: 5_000, killSignal: 'SIGKILL' });
  expect(fs.lstatSync(absolute).isFIFO()).toBe(true);
  const writer = spawn(process.execPath, [
    '-e', "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", '--', absolute, text,
  ], { stdio: ['ignore', 'ignore', 'inherit'], timeout: childTimeout, killSignal: 'SIGKILL' });
  const writerExit = once(writer, 'close').catch((error: unknown) => error);
  try {
    const { stdout } = await run(process.execPath, ['-e', loadSource + probe, '--', root, file], {
      cwd: repo, encoding: 'utf8', timeout: childTimeout, killSignal: 'SIGKILL',
    });
    check(stdout);
    expect(await writerExit, 'FIFO writer exit').toEqual([0, null]);
  } finally {
    writer.kill('SIGKILL');
    await writerExit;
  }
}

const importSource = "import { member } from './real';\nimport { parse } from './csv';\n";

it('rebinds imports from a regular source file', () => {
  write('regular.ts', importSource);
  expect(createImportReader(root).mappings('regular.ts', 'typescript').map((m) => m.source))
    .toEqual(['./real', './csv']);
});

it.runIf(linux)('rebinds imports through a source symlink', () => {
  write('regular.ts', importSource);
  fs.symlinkSync('regular.ts', path.join(root, 'linked.ts'));
  expect(createImportReader(root).mappings('linked.ts', 'typescript').map((m) => m.source))
    .toEqual(['./real', './csv']);
});

it.runIf(linux)('rebinds imports read from a FIFO', async () => {
  await checkFifo('pipe.ts', importSource, `
    const { createImportReader } = require('./src/resolution/module-importers');
    const mappings = createImportReader(root).mappings(file, 'typescript');
    process.stdout.write(mappings.map((m) => m.source).join(','));
  `, (output) => expect(output, 'comma-separated imports read from pipe.ts').toBe('./real,./csv'));
}, 60_000);

it.runIf(linux)('reopens a failed call when an ambient declaration is reread from a FIFO', async () => {
  // The aliased mammoth call from ambient-module-imports.test.ts.
  write('src/app.ts', "import { convertToHtml as toHtml } from 'mammoth';\nexport function run() { toHtml({ path: 'a' }); }\n");
  await checkFifo('typings/mammoth/index.d.ts', `declare module 'mammoth' {
  export function convertToHtml(input: { path: string }): Promise<{ value: string }>;
}
`, `
    const { CodeGraph } = require('./src');
    const { createImportReader, reopenReferencesThroughDeclaredPackages } = require('./src/resolution/module-importers');
    const graph = CodeGraph.initSync(root);
    try {
      const queries = graph.queries;
      const location = { filePath: 'src/app.ts', language: 'typescript', startColumn: 0, endColumn: 1, updatedAt: 0 };
      queries.insertNode({ ...location, id: 'import', kind: 'import', name: 'mammoth', qualifiedName: 'mammoth', startLine: 1, endLine: 1 });
      queries.insertNode({ ...location, id: 'run', kind: 'function', name: 'run', qualifiedName: 'run', startLine: 2, endLine: 2 });
      const call = { ...location, fromNodeId: 'run', referenceKind: 'calls', referenceName: 'toHtml', line: 2, column: 24 };
      queries.insertUnresolvedRefsBatch([call]);
      if (queries.markReferencesFailed([call]) !== 1) throw new Error('Expected one parked call to toHtml');
      const reopened = reopenReferencesThroughDeclaredPackages(queries, createImportReader(root), root, [file], queries.getMaxEdgeId());
      const pending = queries.getUnresolvedReferencesBatch(0, 2).map((ref) => ref.referenceName);
      process.stdout.write(JSON.stringify({ reopened, pending }));
    } finally {
      graph.close();
    }
  `, (output) => expect(JSON.parse(output)).toEqual({ reopened: 1, pending: ['toHtml'] }));
}, 60_000);

it.runIf(linux)('resolves a promoted Go method after scanning an unread Go file from a FIFO', async () => {
  // The Pod, TypeMeta and ObjectMeta fixture from go-unread-file-methods.test.ts.
  write('go.mod', 'module example.com/app\n\ngo 1.22\n');
  write('meta/meta.go', `package meta

type TypeMeta struct { Kind string }
func (m *TypeMeta) String() string { return m.Kind }
type ObjectMeta struct { Name string }
func (m *ObjectMeta) GetName() string { return m.Name }
`);
  write('api/types.go', `package api

import "example.com/app/meta"

type Pod struct {
	meta.TypeMeta
	meta.ObjectMeta
}
`);
  write('caller/caller.go', `package caller

import "example.com/app/api"

func param(pod *api.Pod) string {
	return pod.String()
}
func promoted(pod *api.Pod) string {
	return pod.GetName()
}
`);
  const generated = 'api/generated.pb.go';
  const method = 'package api\n\nfunc (m *Pod) String() string { return "" }\n';
  write(generated, method);
  fs.truncateSync(path.join(root, generated), MAX_SOURCE_FILE_SIZE_BYTES + 1);
  const graph = await CodeGraph.init(root, { index: true });
  try {
    expect(graph.getFiles()).toContainEqual(expect.objectContaining({ path: generated, nodeCount: 0 }));
    expect(graph.getNodesInFile(generated)).toEqual([]);
  } finally {
    graph.close();
  }
  fs.unlinkSync(path.join(root, generated));

  await checkFifo(generated, method, `
    const { CodeGraph } = require('./src');
    const { ReferenceResolver } = require('./src/resolution');
    const { matchMethodCall } = require('./src/resolution/name-matcher');
    const graph = CodeGraph.openSync(root);
    try {
      const resolver = new ReferenceResolver(root, graph.queries);
      resolver.initialize([]);
      const context = resolver.getResolutionContext();
      const resolve = (name, from, line) => {
        const filePath = 'caller/caller.go';
        const { id } = graph.getNodesInFile(filePath).find((node) => node.name === from);
        const result = matchMethodCall({
          fromNodeId: id, referenceName: 'pod.' + name, referenceKind: 'calls',
          line, column: 8, filePath, language: 'go',
        }, context);
        const target = result && graph.getNode(result.targetNodeId);
        return target ? target.filePath + '::' + target.qualifiedName : null;
      };
      process.stdout.write(JSON.stringify({ own: resolve('String', 'param', 6), promoted: resolve('GetName', 'promoted', 9) }));
    } finally {
      graph.close();
    }
  `, (output) => expect(JSON.parse(output)).toEqual({ own: null, promoted: 'meta/meta.go::ObjectMeta::GetName' }));
}, 60_000);
