import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from '../src/shared/witnesses';

it('witnesses the directory and bytes of off-manifest C# static using inputs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-csharp-witness-'));
  const privateState = path.join(root, '.codegraph-build-csharp');
  const project = 'src/App.csproj';
  const write = (file: string, text: string) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  const props = (target: string) => `<Project><ItemGroup><Using Include="App.${target}" Static="true"/></ItemGroup></Project>`;
  try {
    fs.mkdirSync(privateState);
    write(project, props('Primary'));
    write('src/Primary.cs', 'namespace App; public static class Primary { public static void Build() {} }');
    write('src/Alternate.cs', 'namespace App; public static class Alternate { public static void Build() {} }');
    write('src/sub/Caller.cs', 'namespace App; public class Caller { public void Run() { Build(); } }');
    prepareInputRecording(privateState, ['src/Primary.cs', 'src/Alternate.cs', 'src/sub/Caller.cs']);
    vi.stubEnv('CODEGRAPH_DIR', path.basename(privateState));
    vi.stubEnv(RECORD_SHARED_INPUTS, '1');
    const graph = await CodeGraph.init(root);
    try {
      expect((await graph.indexAll()).success).toBe(true);
      const node = graph.getNodesInFile('src/sub/Caller.cs').find(n => n.name === 'Run');
      expect(node).toBeDefined();
      expect(graph.getOutgoingEdgesFrom([node!.id]).filter(e => e.kind === 'calls').map(e => graph.getNode(e.target)?.qualifiedName))
        .toEqual(['App::Primary::Build']);
    } finally { graph.close(); }

    const witnesses = readInputRecording(privateState);
    const config = witnesses.find(witness => witness.kind === 'text' && witness.input === project);
    const listing = witnesses.find(witness => witness.kind === 'csharp-project-files' && witness.input === 'src');
    expect(config).toBeDefined();
    expect(listing).toBeDefined();
    if (!config || !listing) throw new Error('Missing project input witnesses');
    vi.stubEnv(RECORD_SHARED_INPUTS, '0');
    const connection = DatabaseConnection.open(getDatabasePath(root), { readOnly: true });
    try {
      const resolver = new ReferenceResolver(root, new QueryBuilder(connection.getDb()));
      expect(resolver.replayInput(config)).toBe(config.answer);
      expect(resolver.replayInput(listing)).toBe(listing.answer);
      write('src/unrelated.txt', 'not project configuration');
      expect(resolver.replayInput(listing)).toBe(listing.answer);
      write(project, props('Alternate'));
      expect(resolver.replayInput(config)).not.toBe(config.answer);
      fs.renameSync(path.join(root, project), path.join(root, 'src/Directory.Build.props'));
      expect(resolver.replayInput(listing)).not.toBe(listing.answer);
    } finally { connection.close(); }
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
