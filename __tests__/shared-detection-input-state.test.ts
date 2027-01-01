/**
 * INFRA-6812 R9 repair plan, PR c2 (ruling 200; C2Review L5): the input of a
 * detection context (recordDetection) keeps the state of the reader it wraps.
 * A read through that state (readResolverSource, lastWorkspaceDiscovery)
 * answers through the detection context as it does through the reader, and
 * the detection record names each path it read.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createInputReader, lastWorkspaceDiscovery, readResolverSource } from '../src/resolution/input-reader';
import type { ResolutionContext } from '../src/resolution/types';
import { DetectionReads, recordDetection } from '../src/shared/framework-detection';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A detection context over a checkout that holds `files`, recording into `reads`. */
function detection(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-detection-input-'));
  directories.push(root);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const input = createInputReader(root, undefined, { profile: 'detection' });
  const reads = new DetectionReads();
  const context = recordDetection({ input, getProjectRoot: () => root } as unknown as ResolutionContext, reads);
  return { input, reads, context };
}

test('readResolverSource through the detection context reads the file and records its path', () => {
  const text = 'export const app = 1;\n';
  const { context, input, reads } = detection({ 'src/app.ts': text, 'src/other.ts': 'export {};\n' });
  expect(readResolverSource(input, 'src/app.ts', 1024).bytes?.toString('utf8'), 'the reader itself').toBe(text);
  expect(reads.part([]).sources, 'a read of the wrapped reader is not the detection context\'s').toEqual([]);

  expect(readResolverSource(context.input, 'src/app.ts', 1024).bytes?.toString('utf8'), 'through the detection context').toBe(text);
  const part = reads.part([]);
  expect(part.sources, 'paths the detection read').toEqual(['src/app.ts']);
  expect(part.opaque, 'a project path names its read').toBe(false);
});

test('a workspace discovery made through the detection context is visible through it', () => {
  const { context, input, reads } = detection({
    'package.json': `${JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] })}\n`,
    'packages/a/package.json': `${JSON.stringify({ name: 'a' })}\n`,
  });
  context.input.derived('workspace-fingerprint', '.');
  const discovery = lastWorkspaceDiscovery(input);
  expect(discovery?.manifests.length, 'manifests the derived read discovered').toBeGreaterThan(0);
  expect(lastWorkspaceDiscovery(context.input), 'the discovery, through the detection context').toBe(discovery);
  expect(reads.part([]).opaque, 'a derived read names no path').toBe(true);
});
