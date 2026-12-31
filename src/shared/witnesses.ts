import { createHash } from 'node:crypto';
import type { DerivedInput, InputOperation, InputRecorder, VerifyInputText } from '../resolution/input-reader';
import type { WorkspacePackages } from '../resolution/workspace-packages';

export interface InputWitness { op: InputOperation; digest: string }

const DERIVED_NAMES = {
  'csharp-project-usings': true,
  'vb-project-info': true,
  'workspace-fingerprint': true,
  'cargo-aliases': true,
  'package-location': true,
  'cpp-include-dirs': true,
} satisfies Record<DerivedInput, true>;

export function inputOperationKey(op: InputOperation): string {
  const identity = [op.op, op.path, op.profile];
  switch (op.op) {
    case 'readText': return JSON.stringify([...identity, op.maxBytes]);
    case 'kind': return JSON.stringify(identity);
    case 'list': return op.entries === 'typed' ? JSON.stringify([...identity, op.entries])
      : JSON.stringify([...identity, op.entries, op.skip, op.dot]);
    case 'derived': return JSON.stringify([...identity, op.name, 'packageName' in op ? op.packageName : undefined]);
  }
}

export function isInputWitness(value: unknown): value is InputWitness {
  if (value === null || typeof value !== 'object' || !('op' in value) || !('digest' in value) ||
      typeof value.digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.digest)) return false;
  const op = value.op;
  if (op === null || typeof op !== 'object' || !('path' in op) || typeof op.path !== 'string' ||
      !('profile' in op) || (op.profile !== 'resolver' && op.profile !== 'detection') || !('op' in op)) return false;
  switch (op.op) {
    case 'readText': return !('maxBytes' in op) || (Number.isSafeInteger(op.maxBytes) && (op.maxBytes as number) >= 0);
    case 'kind': return true;
    case 'list': return 'entries' in op && (op.entries === 'directory' || op.entries === 'file' || op.entries === 'any' || op.entries === 'typed') &&
      (!('dot' in op) || typeof op.dot === 'boolean') &&
      (!('skip' in op) || (Array.isArray(op.skip) && op.skip.every(name => typeof name === 'string')));
    case 'derived': return 'name' in op && typeof op.name === 'string' && Object.hasOwn(DERIVED_NAMES, op.name) &&
      (op.name === 'package-location'
        ? 'packageName' in op && typeof op.packageName === 'string' && /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/.test(op.packageName)
        : !('packageName' in op));
    default: return false;
  }
}

function answerDigest(operation: InputOperation, answer: unknown): string {
  if (operation.op === 'readText') {
    // The UTF-8 and Latin-1 consumers share the same captured bytes.
    const bytes = answer as Buffer | null;
    const hash = createHash('sha256');
    return (bytes === null ? hash.update('absent') : hash.update('text\0').update(bytes)).digest('hex');
  }
  const encoded = operation.op === 'derived' && operation.name === 'workspace-fingerprint'
    ? (require('../resolution/workspace-packages') as typeof import('../resolution/workspace-packages')).workspaceFingerprint(answer as WorkspacePackages | null)
    : answer instanceof Map ? JSON.stringify([...answer])
    : answer === null ? 'absent' : JSON.stringify(answer);
  return createHash('sha256').update(encoded).digest('hex');
}

export function replayInput(root: string, witness: InputWitness): boolean {
  let digest: string | undefined;
  const { createInputReader } = require('../resolution/input-reader') as typeof import('../resolution/input-reader');
  const reader = createInputReader(root, (operation, answer) => { digest = answerDigest(operation, answer); }, { omitIndexState: true });
  const operation = witness.op;
  switch (operation.op) {
    case 'readText': reader.readText(operation.path, operation); break;
    case 'kind': reader.kind(operation.path, operation); break;
    case 'list':
      if (operation.entries === 'typed') reader.listEntries(operation.path, operation);
      else reader.list(operation.path, operation);
      break;
    case 'derived': reader.derived(operation.name, operation.path, operation); break;
  }
  return digest === witness.digest;
}

export interface SharedBuildInputs {
  record: InputRecorder;
  verifyText: VerifyInputText;
  verifySource: (file: string, bytes: Buffer | null, size: number) => void;
  sourceReadFailed: (file: string) => void;
}

export function collectInputWitnesses(): { record: InputRecorder; witnesses: () => InputWitness[] } {
  const inputs = new Map<string, InputWitness>();
  let changed: string | undefined;
  return {
    record(op, answer) {
      const witness = { op, digest: answerDigest(op, answer) };
      const key = inputOperationKey(witness.op);
      const previous = inputs.get(key);
      if (previous && previous.digest !== witness.digest) changed ??= witness.op.path;
      inputs.set(key, witness);
    },
    witnesses() {
      if (changed !== undefined) throw new Error(`Resolver input changed during the base build: ${changed}`);
      return [...inputs.keys()].sort().map(key => inputs.get(key)!);
    },
  };
}
