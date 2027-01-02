import * as fs from 'node:fs';
import * as path from 'node:path';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { getCodeGraphDir } from '../directory';
import CodeGraph from '../index';
import { PROJECT_CONFIG_FILENAME, withObservedProjectConfig } from '../project-config';
import { isMissingPathError } from '../utils';
import { sharedCheckout } from './config';
import { verifyNativeRetirementContent, type NativeRetirementView } from './retirement-native-check';
import { readWithSourceWitness } from './source-witness-linux';
import { checkSharedReadForRelease, readManifest } from './store';
import { digestText } from './witnesses';

const maxReadBudgetMS = 50 * 60 * 1000;

type AdmitExtentView = (checkout: string) => NativeRetirementView['admits'] | null;

interface RetirementRequest {
  checkout: string;
  directory?: string;
  cursor?: string;
  budgetMS: number;
}

function parseRequest(line: string): RetirementRequest {
  const request = JSON.parse(line) as Partial<RetirementRequest> | null;
  if (request === null || typeof request.checkout !== 'string' || !path.isAbsolute(request.checkout) ||
      typeof request.budgetMS !== 'number' || !Number.isSafeInteger(request.budgetMS) || request.budgetMS <= 0 ||
      request.budgetMS > maxReadBudgetMS ||
      (request.directory !== undefined && (typeof request.directory !== 'string' || !request.directory ||
       request.directory.trim() !== request.directory || request.directory === '.' || request.directory.includes('..') ||
       /[/\\\0]/.test(request.directory))) ||
      (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length > 256))) {
    throw new Error('Invalid retirement verification request');
  }
  return request as RetirementRequest;
}

function directoryIdentity(directory: string): string {
  const stats = fs.statSync(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Retirement view is no longer a directory');
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

function readConfig(root: string, admit: NativeRetirementView['admits']): string | null {
  const filename = path.join(root, PROJECT_CONFIG_FILENAME);
  let descriptor: number;
  try {
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || !admit(filename, descriptor, before)) throw new Error('Retirement policy is outside the qualified view');
    const observed = readWithSourceWitness(descriptor, () => {
      const text = fs.readFileSync(descriptor, 'utf8');
      const after = fs.lstatSync(filename, { bigint: true });
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) {
        throw new Error('Retirement policy changed while it was read');
      }
      return text;
    });
    if (observed.witness === null) throw new Error('Retirement policy has no writer-exclusion witness');
    return observed.value;
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Serve the owner using only native descriptors that the launcher admits. */
export async function runNativeRetirementVerifier(admitExtentView: AdmitExtentView): Promise<void> {
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  const inheritedDirectory = process.env.CODEGRAPH_DIR;
  for await (const line of input) {
    const request = parseRequest(line);
    const deadline = performance.now() + request.budgetMS;
    const directory = request.directory ?? inheritedDirectory;
    if (directory === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = directory;
    let indexPath = path.join(request.checkout, directory || '.codegraph');
    const unavailable = { contentCheck: 'unknown', mismatched: [], unreadable: ['.'] };
    let result: object = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    try {
      const shared = sharedCheckout(request.checkout, { checkUnlistedOverlay: true });
      if (!shared || shared.root !== request.checkout) throw new Error('Cannot authenticate the shared checkout');
      indexPath = getCodeGraphDir(shared.root);
      const { status, graph } = CodeGraph.openShared(shared);
      result = { indexPath, ...status, ...unavailable };
      if (graph) {
        try {
          const admit = admitExtentView(shared.root);
          if (status.state === 'ready' && status.generation && admit) {
            const rootIdentity = directoryIdentity(shared.root);
            const indexIdentity = directoryIdentity(indexPath);
            const manifest = readManifest(shared.repoDir, status.generation);
            const witnesses = manifest.resolutionInputs.filter(input =>
              input.kind === 'text' && input.detail === 'disk' && input.input === PROJECT_CONFIG_FILENAME);
            let verified: ReturnType<typeof verifyNativeRetirementContent> = {
              contentCheck: 'unknown', mismatched: [], unreadable: [PROJECT_CONFIG_FILENAME],
            };
            const witness = witnesses.length === 1 ? witnesses[0]?.answer : undefined;
            if (witness !== undefined) {
              const config = readConfig(shared.root, admit);
              const policyChanged = { contentCheck: 'mismatch' as const, mismatched: [PROJECT_CONFIG_FILENAME], unreadable: [] };
              if (digestText(config) !== witness) {
                verified = policyChanged;
              } else {
                verified = withObservedProjectConfig(shared.root, config, () => verifyNativeRetirementContent(
                  graph, { admits: admit }, request.cursor, () => performance.now() >= deadline,
                ));
                if (digestText(readConfig(shared.root, admit)) !== witness) verified = policyChanged;
              }
            }
            checkSharedReadForRelease(shared, status);
            if (rootIdentity !== directoryIdentity(shared.root) || indexIdentity !== directoryIdentity(indexPath)) {
              throw new Error('Retirement checkout view changed during verification');
            }
            result = { indexPath, ...status, ...verified };
          }
        } finally {
          graph.close();
        }
      }
    } catch (error) {
      process.stderr.write(`CodeGraph retirement verification for ${request.checkout}: ${String(error)}\n`);
      result = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    }
    if (!process.stdout.write(`${JSON.stringify(result)}\n`)) await once(process.stdout, 'drain');
  }
}
