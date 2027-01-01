import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCodeGraphDir } from '../directory';
import type { DerivedInput, InputOperation, InputRecorder, InputWitness } from '../resolution/input-reader';
import type { InputFile, admitSourceReads } from './snapshot';

export type { InputWitness } from '../resolution/input-reader';
/** A snapshot verifier of a source read: its bytes, or null with the size of a file over the read's limit. */
export type SourceReadVerifier = ReturnType<typeof admitSourceReads>;
export const RECORD_SHARED_INPUTS = 'CODEGRAPH_RECORD_SHARED_INPUTS';
const SNAPSHOT_INPUTS = 'sealed-inputs.json';
const OBSERVATIONS = 'resolution-inputs.jsonl';
const DERIVED_NAMES = {
  'csharp-project-usings': true,
  'vb-project-info': true,
  'workspace-fingerprint': true,
  'cargo-aliases': true,
  'package-location': true,
  'cpp-include-dirs': true,
} satisfies Record<DerivedInput, true>;

/** Existing reference receipts use their own encoding and are independent of the input witness format. */
export function digestText(text: string | null): string {
  return text === null ? 'absent' : createHash('sha256').update(text).digest('hex');
}

export function prepareInputRecording(directory: string, inputs: readonly InputFile[]): void {
  fs.writeFileSync(path.join(directory, SNAPSHOT_INPUTS), JSON.stringify(inputs), { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(directory, OBSERVATIONS), '', { flag: 'wx', mode: 0o600 });
}

export function inputOperationKey(op: InputOperation): string {
  const identity = [op.op, op.path, op.profile];
  switch (op.op) {
    case 'readText': return JSON.stringify([...identity, op.maxBytes]);
    case 'kind': return JSON.stringify(identity);
    case 'list': return JSON.stringify([...identity, op.entries, op.skip, op.dot]);
    case 'derived': return JSON.stringify([...identity, op.name, 'packageName' in op ? op.packageName : undefined]);
  }
}

export function openInputRecording(root: string, admit: typeof admitSourceReads) {
  if (process.env[RECORD_SHARED_INPUTS] !== '1') return undefined;
  const directory = getCodeGraphDir(root);
  if (!path.basename(directory).startsWith('.codegraph-build-')) throw new Error('Resolver input recording requires a private base build');
  const inputs: InputFile[] = JSON.parse(fs.readFileSync(path.join(directory, SNAPSHOT_INPUTS), 'utf8'));
  const verify = admit(root, inputs);
  const log = path.join(directory, OBSERVATIONS);
  const seen = new Map<string, string>();
  function append(record: unknown): void {
    // Each worker has its own recorder. A single append keeps each observation together.
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
    try { fs.writeFileSync(fd, JSON.stringify(record) + '\n'); }
    finally { fs.closeSync(fd); }
  }
  const record: InputRecorder = witness => {
    const key = inputOperationKey(witness.op);
    if (seen.get(key) === witness.digest) return;
    seen.set(key, witness.digest);
    append(witness);
  };
  // A file over the read's limit answers null with its size (readTextBytes). Its snapshot digest covers
  // every byte, so the read is covered as a byte read is: a change to the file is a changed source
  // input, which reaches its readers, and the read is no unowned operation (B3RevFix2 F2-M1).
  // Each such file is hashed once per recording.
  const oversize = new Map<string, number>();
  const verifyText = (file: string, bytes: Buffer | null, size?: number): boolean => {
    if (bytes === null && size === undefined) return false;
    try {
      if (bytes !== null) return verify(file, bytes);
      const verified = oversize.get(file);
      if (verified !== undefined) {
        if (verified !== size) throw new Error(`File changed during shared snapshot: ${file}`);
        return true;
      }
      if (!verify(file, null, undefined, size)) return false;
      oversize.set(file, size!);
      return true;
    } catch (error) {
      // Some resolver consumers intentionally ignore errors. Keep the verification failure.
      append({ changed: file });
      throw error;
    }
  };
  return { record, verifyText };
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
    case 'list': return 'entries' in op && (op.entries === 'directory' || op.entries === 'file' || op.entries === 'any') &&
      (!('dot' in op) || typeof op.dot === 'boolean') &&
      (!('skip' in op) || (Array.isArray(op.skip) && op.skip.every(name => typeof name === 'string')));
    case 'derived': return 'name' in op && typeof op.name === 'string' && Object.hasOwn(DERIVED_NAMES, op.name) &&
      (op.name === 'package-location'
        ? 'packageName' in op && typeof op.packageName === 'string' && /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/.test(op.packageName)
        : !('packageName' in op));
    default: return false;
  }
}

export function readInputRecording(directory: string): InputWitness[] {
  const inputs = new Map<string, InputWitness>();
  const text = fs.readFileSync(path.join(directory, OBSERVATIONS), 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    const record: unknown = JSON.parse(line);
    if (!isInputWitness(record)) {
      if (record && typeof record === 'object' && 'changed' in record) {
        throw new Error(`Resolver input changed during the base build: ${record.changed}`);
      }
      throw new Error('Malformed resolver input observation');
    }
    const key = inputOperationKey(record.op);
    const previous = inputs.get(key);
    if (previous && previous.digest !== record.digest) {
      throw new Error(`Resolver input changed during the base build: ${record.op.path}`);
    }
    inputs.set(key, record);
  }
  return [...inputs.keys()].sort().map(key => inputs.get(key)!);
}

type ReadKind = 'text' | 'directory' | 'exists';
interface ReadBarrier {
  kind: ReadKind;
  path: string;
  before: string;
  resume: string;
  after: string;
  finish: string;
}

export class ReplayInputChecks {
  private readonly observations = new Map<string, InputWitness>();
  private readonly verifiedSizes = new Map<string, number>();
  /** Files read as null over a read's limit whose snapshot digest matched, with the size read. */
  private readonly verifiedOversize = new Map<string, number>();
  private changed: string | undefined;
  private barrier: ReadBarrier | undefined;

  constructor(
    private readonly root: string,
    private readonly verifyBytes: SourceReadVerifier,
  ) {
    const config = process.env.CODEGRAPH_SHARED_READ_BARRIER;
    if (config) {
      const barrier = JSON.parse(config) as ReadBarrier;
      if (!['text', 'directory', 'exists'].includes(barrier.kind) || typeof barrier.path !== 'string' ||
          ![barrier.before, barrier.resume, barrier.after, barrier.finish].every(file => typeof file === 'string' && path.isAbsolute(file))) {
        throw new Error('Invalid CODEGRAPH_SHARED_READ_BARRIER');
      }
      this.barrier = barrier;
    }
  }

  record: InputRecorder = witness => {
    const key = inputOperationKey(witness.op);
    const previous = this.observations.get(key);
    if (previous?.digest === witness.digest) return;
    if (previous) this.changed ??= witness.op.path;
    this.observations.set(key, witness);
  };

  probe = <T>(op: InputOperation, read: () => T): T => {
    const kind = op.op === 'readText' ? 'text' : op.op === 'list' ? 'directory' : op.op === 'kind' ? 'exists' : undefined;
    const barrier = this.barrier;
    if (!barrier || barrier.kind !== kind || path.resolve(this.root, barrier.path) !== path.resolve(this.root, op.path)) return read();
    this.barrier = undefined;
    const wait = (gate: string) => {
      const until = performance.now() + 30_000;
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(gate)) {
        if (performance.now() >= until) throw new Error(`Shared input read barrier timed out: ${gate}`);
        Atomics.wait(sleep, 0, 0, 10);
      }
    };
    fs.writeFileSync(barrier.before, '', { flag: 'wx' });
    wait(barrier.resume);
    try { return read(); }
    finally {
      fs.writeFileSync(barrier.after, '', { flag: 'wx' });
      wait(barrier.finish);
    }
  };

  verifyText = (file: string, bytes: Buffer | null, size?: number): boolean => {
    if (bytes !== null) return this.check(file, bytes);
    const verifiedSize = this.verifiedSizes.get(file);
    if (verifiedSize !== undefined) {
      if (size !== verifiedSize) this.changed ??= file;
      return true;
    }
    // Over the read's limit: covered by the file's snapshot digest, as in the base recording (F2-M1).
    if (size === undefined) return false;
    const oversize = this.verifiedOversize.get(file);
    if (oversize !== undefined) {
      if (size !== oversize) this.changed ??= file;
      return true;
    }
    try {
      if (!this.verifyBytes(file, null, undefined, size)) return false;
    } catch {
      // As check(): the caller may treat the read as optional. Verification may not.
      this.changed ??= file;
      return false;
    }
    this.verifiedOversize.set(file, size);
    return true;
  };

  check(file: string, bytes: Buffer): boolean {
    try {
      if (!this.verifyBytes(file, bytes)) return false;
      this.verifiedSizes.set(file, bytes.length);
      return true;
    } catch {
      // The caller may treat the read as optional. Verification may not.
      this.changed ??= file;
      return false;
    }
  }

  hasVerifiedBytes(file: string): boolean {
    return this.verifiedSizes.has(file);
  }

  observed(): InputWitness[] {
    if (this.changed !== undefined) throw new Error(`Resolver input changed during replay: ${this.changed}`);
    return [...this.observations.values()];
  }
}
