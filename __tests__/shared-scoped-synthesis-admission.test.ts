import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture, writeDerivedReads } from '../src/shared/resolution-dependencies';
import { createSynthesisAdmissionCapture, planScopedSynthesisAdmission } from '../src/shared/scoped-synthesis-admission';

const registryPass = 'registryEdges';
const yieldToLoop = async () => {};

test.each([true, false])('requires a complete input receipt (capture=%s) before retaining a registry slot', async (hasCapture) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-admission-'));
  const overlay = createDatabase(':memory:').db;
  try {
    const baseFile = path.join(directory, 'base.db');
    const base = createDatabase(baseFile).db;
    const dispatchFile = 'dispatch.ts';
    const handlerFile = 'handlers.ts';
    const dispatch = [
      'const handlers = { accept: acceptTask, refuse: refuseTask };',
      'export function run(key: string) { handlers[key](); }',
    ].join('\n');
    const readPaths: string[] = [];
    const context = {
      getNodesInFile: () => [],
      readFile(file: string) {
        readPaths.push(file);
        return fs.readFileSync(path.join(directory, file), 'utf8');
      },
    };
    fs.writeFileSync(path.join(directory, dispatchFile), dispatch);
    const originalHandlers = 'export function unrelatedTask() {}\n';
    fs.writeFileSync(path.join(directory, handlerFile), originalHandlers);
    try {
      const seal = new ResolutionDependencyCapture(base);
      if (hasCapture) {
        const capture = createSynthesisAdmissionCapture(context);
        // The unchanged dispatcher is still a potential producer with no resolved handlers.
        capture.observeFile(dispatchFile, dispatch);
        capture.observeFile(handlerFile, originalHandlers);
        writeDerivedReads(base, capture.reads());
      }
      seal.seal();
    } finally {
      base.close();
    }
    overlay.prepare('ATTACH DATABASE ? AS base').run(baseFile);
    new ResolutionDependencyCapture(overlay);

    const plan = (changedFiles: string[]) => planScopedSynthesisAdmission({
      context, changedFiles, priorReads: priorDerivedReads(overlay, 'main'),
      activePasses: new Set([registryPass]), onYield: yieldToLoop,
      isIndexedFile: file => fs.existsSync(path.join(directory, file)),
    });

    // A definition can make an unchanged dispatch site viable. The planner reads only the edit.
    fs.writeFileSync(path.join(directory, handlerFile), 'export function acceptTask() {}\nexport function refuseTask() {}\n');
    expect((await plan([handlerFile])).settledPasses).not.toContain(registryPass);
    expect(readPaths).not.toContain(dispatchFile);
    fs.unlinkSync(path.join(directory, dispatchFile));
    const retired = await plan([dispatchFile]);
    expect(retired.settledPasses).not.toContain(registryPass);
    if (!hasCapture) {
      expect((await plan([])).settledPasses).toEqual([]);
      return;
    }

    const retirement = retired.derivedPartitions.find(update => update.pass === registryPass);
    expect(retirement).toMatchObject({ partition: dispatchFile, reads: [] });
    publishDerivedPartitions(overlay, [retirement!]);
    expect((await plan([])).settledPasses).toEqual([registryPass]);

    fs.writeFileSync(path.join(directory, dispatchFile), dispatch);
    const added = await plan([dispatchFile]);
    expect(added.settledPasses).not.toContain(registryPass);
    const addition = added.derivedPartitions.find(update => update.pass === registryPass);
    expect(addition?.reads).toHaveLength(1);
    publishDerivedPartitions(overlay, [addition!]);
    expect((await plan([])).settledPasses).not.toContain(registryPass);
  } finally {
    overlay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
